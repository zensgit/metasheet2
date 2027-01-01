<template>
  <PageShell width="wide">
    <section class="integration-workbench">
      <p class="integration-workbench__eyebrow">Data Factory</p>
      <PageHeader title="实施设置" subtitle="管道、映射、读取源审批、运行监控和 Bridge 观测。日常连接系统请回到连接器目录。K3 目标永久只读、不写回；通用 HTTP 外发默认关闭。">
        <template #actions>
          <div class="integration-workbench__header-links">
            <router-link class="integration-workbench__k3-link" to="/integrations/workbench" data-testid="workbench-back-to-catalog">返回连接器目录</router-link>
            <router-link class="integration-workbench__k3-link" to="/integrations/k3-wise">K3 WISE 预设模板</router-link>
            <router-link class="integration-workbench__k3-link" to="/help/integration" data-testid="integration-help-link">
              {{ bi('帮助', 'Help') }}
            </router-link>
          </div>
        </template>
      </PageHeader>

      <nav class="integration-workbench__flow" aria-label="data factory flow" data-testid="data-factory-flow">
        <div v-for="step in flowSteps" :key="step.title" class="integration-workbench__flow-step">
          <strong>{{ step.title }}</strong>
          <span>{{ step.description }}</span>
        </div>
      </nav>
      <div class="integration-workbench__quick-flow" data-testid="data-factory-quick-flow">
        <strong>操作路径</strong>
        <span>1. 选来源系统 -> 2. 选来源数据集 -> 3. 选目标系统 -> 4. 选目标数据集 -> 5. 配映射 -> 6. Dry-run -> 7. 推送</span>
      </div>

      <div v-if="statusMessage" class="integration-workbench__status" :data-kind="statusKind">
        {{ statusMessage }}
      </div>

      <div class="integration-workbench__body">
        <IntegrationWorkbenchRail
          :groups="railGroups"
          :active-group-id="activeRailGroupId"
          :tr="bi"
          @select="scrollToRailGroup"
        />
        <div class="integration-workbench__sections">

    <!-- 对接总览: the FIRST screen. Read-only summary; both actions are navigation into the
         existing 连接管理 affordances below, never a second editor. -->
    <IntegrationHubOverviewSection
      :scope="currentScope()"
      @open-connection="openConnectionFromOverview"
      @open-connections="scrollToConnections"
    />

    <IntegrationConnectionSection
      :bi="bi"
      :refresh-bootstrap="refreshBootstrap"
      :show-connection-guide="showConnectionGuide"
      :show-sql-setup="showSqlSetup"
      :inventory-summary="inventorySummary"
      :systems="systems"
      :connection-status-label="connectionStatusLabel"
      :runtime-blocker-for-system="runtimeBlockerForSystem"
      :connection-scope-write-block="connectionScopeWriteBlock"
      :edit-connection="editConnection"
      :copy-connection="copyConnection"
      :deactivate-connection="deactivateConnection"
      :activate-connection="activateConnection"
      :delete-connection="deleteConnection"
      :deleting-connection-id="deletingConnectionId"
      :adapters="adapters"
      :staging-dataset-cards="stagingDatasetCards"
      :visible-adapters="visibleAdapters"
      :hidden-advanced-system-count="hiddenAdvancedSystemCount"
      :connection-draft-title="connectionDraftTitle"
      :connection-draft="connectionDraft"
      :connection-draft-adapter-options="connectionDraftAdapterOptions"
      :is-data-source-bridge-kind="isDataSourceBridgeKind"
      :on-bridge-data-source-change="onBridgeDataSourceChange"
      :bridge-data-sources="bridgeDataSources"
      :on-data-sources-changed="refreshBridgeDataSourcesAfterPanelChange"
      :bridge-data-source-objects-loading="bridgeDataSourceObjectsLoading"
      :bridge-data-source-object-options="bridgeDataSourceObjectOptions"
      :bridge-data-source-objects-error="bridgeDataSourceObjectsError"
      :selected-bridge-object-summary="selectedBridgeObjectSummary"
      :bridge-data-sources-error="bridgeDataSourcesError"
      :connection-draft-duplicate-warning="connectionDraftDuplicateWarning"
      :connection-draft-role-warning="connectionDraftRoleWarning"
      :connection-draft-json-error="connectionDraftJsonError"
      :saving-connection-draft="savingConnectionDraft"
      :can-save-connection-draft="canSaveConnectionDraft"
      :save-connection-draft="saveConnectionDraft"
      :reset-connection-draft="clearConnectionDraft"
      :scope="scope"
      v-model:inventory-expanded="inventoryExpanded"
      v-model:show-advanced-connectors="showAdvancedConnectors"
      v-model:workspace-input="workspaceInput"
    />

    <section id="int-sec-read-source" class="integration-workbench__panel">
      <el-card shadow="never">
        <template #header>
          <div class="integration-workbench__panel-head">
            <div>
              <h2>读取源配置(顾问自助)</h2>
          <p>标准化第三方 API 只读读取源:S1 结构校验 → 定位容器探测 → 内容寻址保存版本 → 审批。运行时只消费已审批版本;本面板不含写入 / 删除。</p>
        </div>
      </div>
        </template>

      <IntegrationReadSourceConfigPanel :scope="currentScope()" :systems="systems" />
      </el-card>
    </section>

    <section id="int-sec-combination-config" class="integration-workbench__panel">
      <el-card shadow="never">
        <template #header>
          <div class="integration-workbench__panel-head">
            <div>
              <h2>读取源组合配置(顾问/管理员自助)</h2>
          <p>选择两个已审批的 resolver_lookup 读取源,组装成两跳组合:保存版本(内容寻址,幂等)→ 审批后运行时才可选用。本面板不含写入外部系统的能力。</p>
        </div>
      </div>
        </template>

      <IntegrationReadSourceCompositionAuthoringPanel :scope="currentScope()" />
      </el-card>
    </section>

    <section id="int-sec-combination-run" class="integration-workbench__panel">
      <el-card shadow="never">
        <template #header>
          <div class="integration-workbench__panel-head">
            <div>
              <h2>读取源组合运行(顾问/操作员自助)</h2>
          <p>选择已审批的组合链,提供首个业务 key 后运行:中间键由平台派生,证据 values-free,数据仅末跳输出。本面板不含配置编写或写入。</p>
        </div>
      </div>
        </template>

      <IntegrationReadSourceCompositionPanel :scope="currentScope()" />
      </el-card>
    </section>

    <IntegrationObjectTemplateSection
      :source-systems="sourceSystems"
      :is-source-option-disabled="isSourceOptionDisabled"
      :handle-source-system-change="handleSourceSystemChange"
      :source-selector-explanation="sourceSelectorExplanation"
      :selected-plm-approval-capability-entry="selectedPlmApprovalCapabilityEntry"
      :selected-plm-bom-multitable-capability-entry="selectedPlmBomMultitableCapabilityEntry"
      :selected-plm-bom-eco-intent-enabled="selectedPlmBomEcoIntentEnabled"
      :selected-source-plm-data-source-id="selectedSourcePlmDataSourceId"
      :has-runnable-source-system="hasRunnableSourceSystem"
      :show-staging-setup="showStagingSetup"
      :show-sql-setup="showSqlSetup"
      :source-runtime-blocker="sourceRuntimeBlocker"
      :k3-web-api-read-gate-notice="k3WebApiReadGateNotice"
      :sql-channel-disabled-hint="sqlChannelDisabledHint"
      :source-connection-status="sourceConnectionStatus"
      :source-connection-label="sourceConnectionLabel"
      :test-system="testSystem"
      :load-objects="loadObjects"
      :handle-source-object-change="handleSourceObjectChange"
      :source-objects="sourceObjects"
      :source-schema="sourceSchema"
      :target-systems="targetSystems"
      :target-selector-explanation="targetSelectorExplanation"
      :target-connection-status="targetConnectionStatus"
      :target-connection-label="targetConnectionLabel"
      :load-schema="loadSchema"
      :target-objects="targetObjects"
      :target-schema="targetSchema"
      :same-system-notice="sameSystemNotice"
      :protocol-split-notice="protocolSplitNotice"
      :staging-target-mismatch-notice="stagingTargetMismatchNotice"
      :recommended-staging-source-object="recommendedStagingSourceObject"
      :staging-dataset-copy="stagingDatasetCopy"
      :use-recommended-staging-source="useRecommendedStagingSource"
      v-model:source-system-id="sourceSystemId"
      v-model:source-object-name="sourceObjectName"
      v-model:target-system-id="targetSystemId"
      v-model:target-object-name="targetObjectName"
    />

    <IntegrationCleaningDatasetSection
      :source-dataset-title="sourceDatasetTitle"
      :source-dataset-description="sourceDatasetDescription"
      :source-schema="sourceSchema"
      :source-connection-label="sourceConnectionLabel"
      :selected-staging-descriptor="selectedStagingDescriptor"
      :staging-descriptors="stagingDescriptors"
      :get-staging-area-label="getStagingAreaLabel"
      :target-dataset-title="targetDatasetTitle"
      :target-dataset-description="targetDatasetDescription"
      :target-schema="targetSchema"
      :required-target-field-count="requiredTargetFieldCount"
      :staging-dataset-cards="stagingDatasetCards"
      :installing-staging="installingStaging"
      :staging-project-id="stagingProjectId"
      :staging-project-id-scope-status="stagingProjectIdScopeStatus"
      :staging-project-id-scope-warning="stagingProjectIdScopeWarning"
      :staging-install-result-text="stagingInstallResultText"
      :install-staging-tables="installStagingTables"
      :use-staging-as-source="useStagingAsSource"
      :use-staging-as-target="useStagingAsTarget"
      :focus-staging-install="focusStagingInstall"
      :on-staging-project-id-input="onStagingProjectIdInput"
      :normalize-staging-project-id-to-scope="normalizeStagingProjectIdToScope"
      v-model:staging-base-id="stagingBaseId"
    />

    <IntegrationMappingRulesSection
      :mappings="mappings"
      :has-source-field-options="hasSourceFieldOptions"
      :source-field-options-for-mapping="sourceFieldOptionsForMapping"
      :source-field-option-text="sourceFieldOptionText"
      :transform-options="transformOptions"
      :mapping-summary="mappingSummary"
      :mapping-detail="mappingDetail"
      :add-mapping="addMapping"
      :remove-mapping="removeMapping"
    />

    <section id="int-sec-run-push" class="integration-workbench__panel">
      <el-card shadow="never">
        <template #header>
          <div class="integration-workbench__panel-head">
            <div>
              <h2>运行与推送</h2>
          <p>先保存清洗流程，再做 dry-run；确认无误后导出或写入多维表。K3 目标永久只读、不提供 Save-only 写回；其余目标推送默认不会 Submit / Audit。</p>
        </div>
        <button type="button" class="integration-workbench__button" data-testid="save-pipeline" :disabled="savingPipeline || !canSavePipeline" @click="savePipeline">
          {{ savingPipeline ? '保存中' : '保存清洗流程' }}
        </button>
      </div>
        </template>


      <IntegrationPipelineRunSection
        :generated-pipeline-name="generatedPipelineName"
        :show-watermark-config="showWatermarkConfig"
        :has-source-field-options="hasSourceFieldOptions"
        :source-field-options-for-value="sourceFieldOptionsForValue"
        :source-field-option-text="sourceFieldOptionText"
        :watermark-config-error="watermarkConfigError"
        :staging-descriptors="stagingDescriptors"
        :save-pipeline-blocked-summary="savePipelineBlockedSummary"
        :dry-run-blocked-summary="dryRunBlockedSummary"
        :dry-run-readiness-items="dryRunReadinessItems"
        :running-pipeline="runningPipeline"
        :can-run-pipeline="canRunPipeline"
        :dry-run-empty-preview-notice="dryRunEmptyPreviewNotice"
        :target-write-fenced="targetWriteFenced"
        :use-generated-pipeline-name="useGeneratedPipelineName"
        :execute-pipeline="executePipeline"
        v-model:pipeline-name="pipelineName"
        v-model:pipeline-mode="pipelineMode"
        v-model:watermark-type="watermarkType"
        v-model:watermark-field="watermarkField"
        v-model:watermark-tiebreaker="watermarkTiebreaker"
        v-model:idempotency-fields-text="idempotencyFieldsText"
        v-model:staging-sheet-id="stagingSheetId"
        v-model:saved-pipeline-id="savedPipelineId"
        v-model:pipeline-run-mode="pipelineRunMode"
        v-model:pipeline-sample-limit="pipelineSampleLimit"
        v-model:allow-save-only-run="allowSaveOnlyRun"
      />

      <IntegrationStockPrepPanel
        :has-integration-admin="auth.hasPermission('integration:admin')"
        :stock-preparation-target-running="stockPreparationTargetRunning"
        :stock-preparation-target-result="stockPreparationTargetResult"
        :stock-preparation-target-summary="stockPreparationTargetSummary"
        :stock-preparation-target-metrics="stockPreparationTargetMetrics"
        :stock-preparation-target-evidence-text="stockPreparationTargetEvidenceText"
        :check-stock-preparation-target-readiness="checkStockPreparationTargetReadiness"
        :ensure-stock-preparation-target="ensureStockPreparationTarget"
        v-model:stock-preparation-target-base-id="stockPreparationTargetBaseId"
      />

      <IntegrationExternalWritePanel
        :external-write-can-dry-run="externalWriteCanDryRun"
        :running-external-write="runningExternalWrite"
        :external-write-can-apply="externalWriteCanApply"
        :external-write-dry-run-result="externalWriteDryRunResult"
        :external-write-review-summary="externalWriteReviewSummary"
        :external-write-acceptance-summary="externalWriteAcceptanceSummary"
        :external-write-acceptance-ready="externalWriteAcceptanceReady"
        :external-write-cleanup-required="externalWriteCleanupRequired"
        :external-write-dry-run-metrics="externalWriteDryRunMetrics"
        :external-write-dry-run-token="externalWriteDryRunToken"
        :external-write-evidence-text="externalWriteEvidenceText"
        :external-write-apply-result="externalWriteApplyResult"
        :external-write-apply-metrics="externalWriteApplyMetrics"
        :external-write-apply-run-id="externalWriteApplyRunId"
        :dry-run-external-write="dryRunExternalWrite"
        :apply-external-write="applyExternalWrite"
        v-model:external-write-accept-review="externalWriteAcceptReview"
        v-model:external-write-accept-cleanup="externalWriteAcceptCleanup"
      />

      <IntegrationTableActionsPanel
        :table-actions="tableActions"
        :bi="bi"
        :table-action-option-label="tableActionOptionLabel"
        :table-action-display-context-items="tableActionDisplayContextItems"
        :table-action-can-dry-run="tableActionCanDryRun"
        :running-table-action="runningTableAction"
        :table-action-can-apply="tableActionCanApply"
        :table-action-apply-command-label="tableActionApplyCommandLabel"
        :table-action-dry-run-result="tableActionDryRunResult"
        :table-action-review-summary="tableActionReviewSummary"
        :table-action-counts="tableActionCounts"
        :table-action-large-bom-bounded="tableActionLargeBomBounded"
        :table-action-bounded-preview-metrics="tableActionBoundedPreviewMetrics"
        :table-action-bounded-error-types="tableActionBoundedErrorTypes"
        :table-action-duplicate-diagnostics="tableActionDuplicateDiagnostics"
        :table-action-duplicate-metrics="tableActionDuplicateMetrics"
        :table-action-duplicate-policies="tableActionDuplicatePolicies"
        :table-action-stored-conflict-policy-count="tableActionStoredConflictPolicyCount"
        :table-action-resolved-duplicate-group-count="tableActionResolvedDuplicateGroupCount"
        :table-action-held-duplicate-group-count="tableActionHeldDuplicateGroupCount"
        :table-action-held-reason-metrics="tableActionHeldReasonMetrics"
        :table-action-duplicate-groups="tableActionDuplicateGroups"
        :table-action-conflict-policy-saving="tableActionConflictPolicySaving"
        :table-action-dry-run-token="tableActionDryRunToken"
        :table-action-manual-confirm-count="tableActionManualConfirmCount"
        :table-action-apply-result="tableActionApplyResult"
        :table-action-evidence-text="tableActionEvidenceText"
        :has-permission="auth.hasPermission"
        :dry-run-table-action="dryRunTableAction"
        :apply-table-action="applyTableAction"
        :on-duplicate-policy-draft-change="onDuplicatePolicyDraftChange"
        :set-duplicate-run-only-policy="setDuplicateRunOnlyPolicy"
        :save-duplicate-table-scope-policy="saveDuplicateTableScopePolicy"
        :revoke-duplicate-table-scope-policy="revokeDuplicateTableScopePolicy"
        v-model:selected-table-action-id="selectedTableActionId"
        v-model:table-action-project-no="tableActionProjectNo"
        v-model:table-action-accept-manual-confirm-hold="tableActionAcceptManualConfirmHold"
        v-model:table-action-accept-duplicate-resolution="tableActionAcceptDuplicateResolution"
      />

      <IntegrationFieldOptionSyncPanel
        :has-integration-admin="auth.hasPermission('integration:admin')"
        :field-option-sync-presets="fieldOptionSyncPresets"
        :stock-preparation-option-sync-placeholder="stockPreparationOptionSyncPlaceholder"
        :stock-preparation-option-sync-can-run="stockPreparationOptionSyncCanRun"
        :syncing-stock-preparation-options="syncingStockPreparationOptions"
        :field-option-sync-path-note="fieldOptionSyncPathNote"
        :stock-preparation-option-sync-evidence-text="stockPreparationOptionSyncEvidenceText"
        :sync-field-options="syncFieldOptions"
        v-model:field-option-sync-preset-id="fieldOptionSyncPresetId"
        v-model:stock-preparation-option-sync-text="stockPreparationOptionSyncText"
      />

      <div class="integration-workbench__export">
        <div>
          <strong>导出清洗结果</strong>
          <p data-testid="cleansed-export-summary">{{ cleansedExportSummary }}</p>
        </div>
        <label>
          <span>导出格式</span>
          <select v-model="cleansedExportFormat" data-testid="cleansed-export-format">
            <option value="csv">CSV</option>
            <option value="xlsx">Excel (.xlsx)</option>
          </select>
        </label>
        <button
          type="button"
          class="integration-workbench__button"
          data-testid="export-cleansed-result"
          :disabled="!canExportCleansedResult"
          @click="exportCleansedResult"
        >
          导出
        </button>
      </div>

      <div class="integration-workbench__hint" data-testid="data-service-placeholder">
        发布 API 数据服务暂不开放。本阶段先用多维表清洗、dry-run、CSV / Excel 导出或 Save-only 推送完成闭环。
      </div>

      <pre data-testid="pipeline-result">{{ pipelineResultText }}</pre>
      </el-card>
    </section>

    <IntegrationMonitoringSection
      :observation-summary="observationSummary"
      :observing-pipeline="observingPipeline"
      :pipeline-runs="pipelineRuns"
      :dead-letters="deadLetters"
      :bi="bi"
      :run-row-summaries="runRowSummaries"
      :is-run-expanded="isRunExpanded"
      :run-detail-id="runDetailId"
      :run-detail-loading="runDetailLoading"
      :run-detail-error="runDetailError"
      :run-detail="runDetail"
      :run-detail-payload-text="runDetailPayloadText"
      :run-detail-polling="runDetailPolling"
      :refresh-run-detail="refreshRunDetail"
      :run-provenance-expanded="runProvenanceExpanded"
      :run-provenance-loading="runProvenanceLoading"
      :run-provenance-error="runProvenanceError"
      :run-provenance-entries="runProvenanceEntries"
      :run-provenance-truncation-notice="runProvenanceTruncationNotice"
      :run-provenance-can-load-more="runProvenanceCanLoadMore"
      :run-provenance-loading-more="runProvenanceLoadingMore"
      :run-provenance-load-more-error="runProvenanceLoadMoreError"
      :load-more-run-provenance="loadMoreRunProvenance"
      :toggle-run-provenance="toggleRunProvenance"
      :dead-letter-error-label="deadLetterErrorLabel"
      :dead-letter-error-hint="deadLetterErrorHint"
      :is-dead-letter-replayable="isDeadLetterReplayable"
      :confirm-replay-dead-letter-id="confirmReplayDeadLetterId"
      :replaying-dead-letter-id="replayingDeadLetterId"
      :can-view-row-provenance="canViewRowProvenance"
      :is-row-provenance-expanded="isRowProvenanceExpanded"
      :is-row-provenance-loading="isRowProvenanceLoading"
      :row-provenance-error="rowProvenanceError"
      :row-provenance-timeline="rowProvenanceTimeline"
      :row-provenance-attrs-summary="rowProvenanceAttrsSummary"
      :refresh-pipeline-observation="refreshPipelineObservation"
      :toggle-run-summaries="toggleRunSummaries"
      :open-run-detail="openRunDetail"
      :close-run-detail="closeRunDetail"
      :request-replay="requestReplay"
      :cancel-replay="cancelReplay"
      :replay-dead-letter="replayDeadLetter"
      :toggle-dead-letter-provenance="toggleDeadLetterProvenance"
    />

    <IntegrationPayloadPreviewSection
      :reference-mapping-domains="referenceMappingDomains"
      :reference-mapping-bindings="referenceMappingBindings"
      :staging-systems="stagingSystems"
      :on-ref-mapping-system-change="onRefMappingSystemChange"
      :on-ref-mapping-object-change="onRefMappingObjectChange"
      :deriving-draft="derivingDraft"
      :derive-error="deriveError"
      :derive-template-draft="deriveTemplateDraft"
      :authored-gated-fields="authoredGatedFields"
      :source-read-only-boundary-notice="sourceReadOnlyBoundaryNotice"
      :preview-payload="previewPayload"
      :preview-text="previewText"
      :preview-provenance="previewProvenance"
      :provenance-source-label="provenanceSourceLabel"
      v-model:sample-record-text="sampleRecordText"
      v-model:payload-template-text="payloadTemplateText"
      v-model:authored-field-rules="authoredFieldRules"
    />

    <!-- BA-UI-1 (docs/development/bridge-agent-admin-page-design-lock-20260707.md): read-only
         Bridge Agent observability. Self-contained section (owns its own service calls to the three
         existing read-only generic routes); the view only hands down the shared systems list + scope. -->
    <IntegrationBridgeAgentSection :systems="systems" :scope="currentScope()" />
        </div>
      </div>
    </section>
  </PageShell>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useAuth } from '../composables/useAuth'
import { useLocale } from '../composables/useLocale'
import { useFeatureFlags } from '../stores/featureFlags'
import PageShell from '../components/layout/PageShell.vue'
import PageHeader from '../components/layout/PageHeader.vue'
import { integrationErrorCodeDisplayLabel, integrationErrorCodeHint, integrationErrorCodeMessageOr } from '../services/integration/errorCodeLabels'
import { isK3ExternalWriteTargetKind } from '../services/integration/writeFence'
import { CONNECTOR_NAME_CONFLICT_CODE, CONNECTOR_NAME_CONFLICT_COPY } from '../services/integration/connectorWizard'
import { buildXlsxBuffer } from '../multitable/import/xlsx-mapping'
import { getDataSourceSchema, listDataSources } from '../data-sources/api'
import { resolveWorkbenchLandingGroupId, WORKBENCH_SECTION_GROUP_IDS } from './integrationWorkbenchLanding'
import type { DataSourceListItem, DataSourceSchemaInfo, DataSourceTableInfo } from '../data-sources/types'
import {
  canReadFromSystem,
  canWriteToSystem,
  applyIntegrationExternalWrite,
  applyIntegrationTableAction,
  deleteIntegrationTableActionConflictPolicies,
  deleteWorkbenchExternalSystem,
  dryRunIntegrationExternalWrite,
  dryRunIntegrationTableAction,
  ensureIntegrationStockPreparationTarget,
  externalSystemScopeTestWriteNote,
  externalSystemScopeWriteBlock,
  getDefaultIntegrationScope,
  getIntegrationStockPreparationTargetReadiness,
  isIntegrationScopedProjectId,
  normalizeIntegrationProjectId,
  getExternalSystemSchema,
  getIntegrationRun,
  getIntegrationRunProvenance,
  getPlmDataSourceCapabilities,
  installIntegrationStaging,
  integrationApiErrorCode,
  isDeadLetterReplayable,
  listIntegrationDeadLetters,
  listIntegrationPipelineRuns,
  listIntegrationProvenanceByRow,
  listIntegrationStagingDescriptors,
  listIntegrationTableActions,
  listIntegrationTableActionConflictPolicies,
  listExternalSystemObjects,
  listIntegrationAdapters,
  listWorkbenchExternalSystems,
  previewIntegrationTemplate,
  replayIntegrationDeadLetter,
  runIntegrationPipeline,
  deriveFieldRulesFromMappings,
  deriveIntegrationTemplate,
  summarizeFieldProvenance,
  saveIntegrationTableActionConflictPolicies,
  syncIntegrationStockPreparationOptions,
  syncIntegrationFieldOptions,
  testExternalSystemConnection,
  upsertWorkbenchExternalSystem,
  upsertIntegrationPipeline,
  type IntegrationAdapterMetadata,
  type IntegrationFieldMapping,
  type IntegrationObjectSchema,
  type IntegrationObjectSchemaField,
  type PlmIntegrationCapabilitiesResult,
  type PlmIntegrationCapabilityFeature,
  type IntegrationDeadLetter,
  type IntegrationExternalWriteApplyResult,
  type IntegrationExternalWriteDryRunResult,
  type IntegrationPipelineMode,
  type IntegrationPipelineRun,
  type IntegrationPipelineRunResult,
  type IntegrationProvenanceTimelineEntry,
  type IntegrationRunProvenancePage,
  type IntegrationTargetWriteSummary,
  type IntegrationStagingDescriptor,
  type IntegrationStagingInstallResult,
  type IntegrationStagingOpenTarget,
  type IntegrationSystemObject,
  type IntegrationFieldRule,
  type IntegrationReferenceMappingSource,
  type IntegrationStockPreparationTargetReadinessResult,
  type IntegrationTableActionApplyResult,
  type IntegrationTableActionConflictPolicyResult,
  type IntegrationTableActionDryRunResult,
  type IntegrationTableActionMetadata,
  type IntegrationStockPreparationOptionSyncResult,
  type IntegrationTemplatePreviewRequest,
  type WorkbenchExternalSystem,
} from '../services/integration/workbench'
import MetaIntegrationFieldRuleAuthoring from '../components/integration/MetaIntegrationFieldRuleAuthoring.vue'
import IntegrationReadSourceConfigPanel from '../components/integration/IntegrationReadSourceConfigPanel.vue'
import IntegrationReadSourceCompositionPanel from '../components/integration/IntegrationReadSourceCompositionPanel.vue'
import IntegrationReadSourceCompositionAuthoringPanel from '../components/integration/IntegrationReadSourceCompositionAuthoringPanel.vue'
import PlmBomReviewPanel from '../components/plm/PlmBomReviewPanel.vue'
import IntegrationWorkbenchRail, {
  type IntegrationWorkbenchRailGroup,
} from '../components/integration/IntegrationWorkbenchRail.vue'
import IntegrationMonitoringSection from '../components/integration/IntegrationMonitoringSection.vue'
import IntegrationCleaningDatasetSection from '../components/integration/IntegrationCleaningDatasetSection.vue'
import IntegrationMappingRulesSection from '../components/integration/IntegrationMappingRulesSection.vue'
import IntegrationObjectTemplateSection from '../components/integration/IntegrationObjectTemplateSection.vue'
import IntegrationPayloadPreviewSection from '../components/integration/IntegrationPayloadPreviewSection.vue'
import IntegrationConnectionSection from '../components/integration/IntegrationConnectionSection.vue'
import IntegrationHubOverviewSection from '../components/integration/IntegrationHubOverviewSection.vue'
import IntegrationBridgeAgentSection from '../components/integration/IntegrationBridgeAgentSection.vue'
import IntegrationPipelineRunSection from '../components/integration/IntegrationPipelineRunSection.vue'
import IntegrationStockPrepPanel from '../components/integration/IntegrationStockPrepPanel.vue'
import IntegrationExternalWritePanel from '../components/integration/IntegrationExternalWritePanel.vue'
import IntegrationTableActionsPanel from '../components/integration/IntegrationTableActionsPanel.vue'
import IntegrationFieldOptionSyncPanel from '../components/integration/IntegrationFieldOptionSyncPanel.vue'

type WorkbenchSide = 'source' | 'target'
type TransformFn = '' | 'trim' | 'upper' | 'lower' | 'toNumber' | 'dictMap'
type ExportFormat = 'csv' | 'xlsx'
type WatermarkType = 'updated_at' | 'monotonic_id'

interface EditableMapping {
  id: string
  sourceField: string
  targetField: string
  transformFn: TransformFn
  dictMapText: string
  required: boolean
  minValueText: string
  maxValueText: string
}

interface SourceFieldOption {
  value: string
  label: string
  type: string
  stale: boolean
}

interface StagingDatasetCard {
  id: string
  name: string
  area: string
  description: string
  fieldCount: number
  openLink: string
}

interface StagingObjectConfig {
  name: string
  sheetId: string
  viewId?: string
  baseId?: string | null
  openLink?: string
  fields: string[]
  fieldDetails?: IntegrationStagingDescriptor['fieldDetails']
  keyFields?: string[]
  mode?: 'append' | 'upsert'
}

type ConnectionDraftRole = WorkbenchExternalSystem['role']
type ConnectionDraftStatus = WorkbenchExternalSystem['status']

interface DuplicateExpandedGroupView {
  ordinal: string
  fingerprint: string
  rowCount: string
  parentShape: string
  quantityShape: string
  attributeShape: string
  stableDiscriminator: string
  currentPolicy: string
  currentScope: string
  draftPolicy: string
  resolutionLabel: string
}

interface ConnectionDraft {
  id: string
  name: string
  kind: string
  role: ConnectionDraftRole
  status: ConnectionDraftStatus
  configText: string
  capabilitiesText: string
  // PR-1: canonical binding for the read-only data-source bridge. The connection only ever
  // references a data_sources id at top level — credentials stay in /data-sources.
  connectionId: string
  dataSourceObject: string
}

interface BridgeDataSourceObjectOption {
  value: string
  label: string
  kind: 'table' | 'view'
  columnCount: number | null
}

interface PlmApprovalCapabilityEntry {
  state: 'enabled' | 'upgrade' | 'loading'
  badge: string
  title: string
  detail: string
  apiVersion: string
  actionStatus: string
}

// P3-C: BOM review is a READ surface (no actions), so its capability entry mirrors the
// approval one minus actionStatus.
interface PlmBomCapabilityEntry {
  state: 'enabled' | 'upgrade' | 'loading'
  badge: string
  title: string
  detail: string
  apiVersion: string
}

type ExportCell = string | number | boolean | null
type ExportRow = Record<string, ExportCell>

const flowSteps = [
  { title: '1. 连接系统', description: '接入 CRM / PLM / ERP / SRM / HTTP / SQL' },
  { title: '2. 选择数据集', description: '选择来源对象、清洗表和目标模板' },
  { title: '3. 多维表清洗', description: '业务人员在表格里修正、审核、补字段' },
  { title: '4. Dry-run / 交付', description: '预览 payload 后导出，或写入多维表；K3 目标只读不写回' },
]
const auth = useAuth()
const { locale } = useLocale()
const { hasFeature } = useFeatureFlags()

// IU-6a: bilingual guidance copy helper — same locale pattern as the IU-1 error labels elsewhere in
// this file (deadLetterErrorLabel/deadLetterErrorHint read `locale.value`); safe to call directly from
// the template without a dedicated computed per string.
function bi(zh: string, en: string): string {
  return locale.value === 'zh-CN' ? zh : en
}

// IU-2a (design-lock §2 IU-2): sticky left rail — six fixed groups mirroring the design-lock's
// 连接管理/读取源/组合/清洗映射/运行与推送/监控与死信 taxonomy. Anchor-navigation only in this slice:
// clicking scrolls the target section into view; the active highlight tracks scroll position via
// IntersectionObserver (feature-detected below — jsdom/older browsers without it simply never
// update the highlight, no crash). Every section stays rendered (no v-if/show-hide) — that is the
// zero-behavior-change invariant this slice is built on.
//
// Some rail groups cover more than one physical <section> (e.g. "组合" spans the composition
// config + run panels; "清洗映射" spans object/template selection, dataset cleaning, mapping
// rules, and the JSON/field-rule/payload-preview panel at the very end of the DOM). The rail
// button scrolls to the FIRST section id in its group; `sectionGroupIds` below drives the active
// highlight for every section id that belongs to a group, regardless of DOM position.
const railGroups = computed<IntegrationWorkbenchRailGroup[]>(() => [
  // 对接总览: 8th group, prepended — the first screen an operator should land on. ADD-ONLY, exactly
  // like the BA-UI-1 group below: every existing group keeps its id, label and target anchor.
  { id: 'hub-overview', label: bi('总览', 'Overview'), targetId: 'int-sec-hub-overview' },
  { id: 'connection', label: bi('连接管理', 'Connections'), targetId: 'int-sec-connection' },
  { id: 'read-source', label: bi('读取源', 'Read Sources'), targetId: 'int-sec-read-source' },
  { id: 'combination', label: bi('组合', 'Composition'), targetId: 'int-sec-combination-config' },
  { id: 'cleaning-mapping', label: bi('清洗映射', 'Cleansing & Mapping'), targetId: 'int-sec-object-template' },
  { id: 'run-push', label: bi('运行与推送', 'Run & Push'), targetId: 'int-sec-run-push' },
  { id: 'monitoring', label: bi('监控与死信', 'Monitoring & Dead Letters'), targetId: 'int-sec-monitoring' },
  // BA-UI-1 (docs/development/bridge-agent-admin-page-design-lock-20260707.md): 7th rail group —
  // ADD-ONLY extension of the IU-2a six (the design-lock says the observability page rides the
  // IU-2 skeleton as a new section, not a separate shell).
  { id: 'bridge-agent', label: bi('Bridge Agent 观测', 'Bridge Agent'), targetId: 'int-sec-bridge-agent' },
])

// Shared with the deep-link landing resolver (views/integrationWorkbenchLanding.ts) so a new
// section can never be observable-but-unlinkable, or linkable-but-unobservable.
const sectionGroupIds: Readonly<Record<string, string>> = WORKBENCH_SECTION_GROUP_IDS

const activeRailGroupId = ref('hub-overview')
let workbenchSectionObserver: IntersectionObserver | null = null

function scrollToRailGroup(group: IntegrationWorkbenchRailGroup): void {
  activeRailGroupId.value = group.id
  if (typeof document === 'undefined') return
  document.getElementById(group.targetId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

// Deep-link landing (整合切片 2026-09-09). `/data-sources` now redirects to
// `/integrations/workbench#int-sec-connection`, so the workbench has to honour an incoming
// anchor itself: the sections are all rendered at once, and a browser's native anchor jump is
// unreliable here because the section content mounts across several async bootstrap ticks.
//
// `useRoute()` returns undefined when this view is mounted without a router (several unit
// specs do exactly that), so every read of it is optional — no router means no deep link,
// which is the same no-op as an unrecognised anchor.
const route = useRoute()

function applyWorkbenchLanding(): void {
  const groupId = resolveWorkbenchLandingGroupId(route)
  if (!groupId) return
  const group = railGroups.value.find((candidate) => candidate.id === groupId)
  if (!group) return
  scrollToRailGroup(group)
}

// Re-run while already on the page: clicking a `#int-sec-...` link from inside the workbench
// changes the hash without remounting, so onMounted alone would never fire again.
watch(
  () => [route?.hash, route?.query?.section] as const,
  () => {
    void nextTick(applyWorkbenchLanding)
  },
)

// 对接总览 -> 连接管理. The overview builds NO editor of its own: it hands the system id back here,
// and the existing `editConnection` (the same function the inventory row's "编辑" button calls)
// loads it into the connection draft. A card naming a system this page has not loaded yet — a
// stale overview after a delete elsewhere — scrolls without selecting rather than throwing.
function scrollToConnections(): void {
  scrollToRailGroup({ id: 'connection', label: bi('连接管理', 'Connections'), targetId: 'int-sec-connection' })
}

function openConnectionFromOverview(systemId: string): void {
  const system = systems.value.find((candidate) => candidate.id === systemId)
  if (system) editConnection(system)
  scrollToConnections()
}

onMounted(() => {
  // After nextTick so the target section element exists in the DOM to scroll to. Ordered
  // BEFORE the observer setup below only for readability — the observer's own callback can
  // still overwrite the highlight later, which is correct: once the operator scrolls, scroll
  // position is the truth.
  void nextTick(applyWorkbenchLanding)
  if (typeof document === 'undefined' || typeof IntersectionObserver === 'undefined') return
  const elements = Object.keys(sectionGroupIds)
    .map((id) => document.getElementById(id))
    .filter((el): el is HTMLElement => el !== null)
  if (elements.length === 0) return
  workbenchSectionObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries.filter((entry) => entry.isIntersecting)
      if (visible.length === 0) return
      const mostVisible = visible.reduce((a, b) => (a.intersectionRatio >= b.intersectionRatio ? a : b))
      const groupId = sectionGroupIds[mostVisible.target.id]
      if (groupId) activeRailGroupId.value = groupId
    },
    { rootMargin: '-96px 0px -60% 0px', threshold: [0, 0.25, 0.5, 0.75, 1] },
  )
  elements.forEach((el) => workbenchSectionObserver?.observe(el))
})

onBeforeUnmount(() => {
  workbenchSectionObserver?.disconnect()
  workbenchSectionObserver = null
  // Q4b: an unmounted view whose timer keeps firing would call getIntegrationRun forever.
  // #5950 review N1: clearing the timer alone is not enough — a read still in flight would land
  // after this and re-arm it. Mark the view disposed (scheduleRunDetailPollingIfNeeded refuses to
  // arm once set) and close the dialog, which bumps the request tokens so every late branch
  // (openRunDetail, refreshRunDetail, the quiet provenance re-pull) returns before scheduling.
  runDetailDisposed = true
  closeRunDetail()
})

const stagingDatasetCopy: Record<string, { area: string; name: string; description: string }> = {
  plm_raw_items: {
    area: '原始区',
    name: 'PLM 原始数据',
    description: '保留第三方系统读入的原始物料、版本和来源字段，避免清洗过程覆盖原始证据。',
  },
  standard_materials: {
    area: '清洗区',
    name: '物料清洗',
    description: '业务主要在这里补齐物料编码、名称、规格、单位和 ERP 回写状态。',
  },
  bom_cleanse: {
    area: '清洗区',
    name: 'BOM 清洗',
    description: '业务主要在这里修正父子件、数量、单位、序号和版本。',
  },
  integration_exceptions: {
    area: '回写区',
    name: '异常处理',
    description: '缺字段、非法数量、单位映射失败等问题会进入这里处理。',
  },
  integration_run_log: {
    area: '回写区',
    name: '运行日志',
    description: '记录 dry-run、Save-only 推送、外部 ID、单据号和错误摘要。',
  },
}
const recommendedStagingSourceByTarget: Record<string, string> = {
  material: 'standard_materials',
  bom: 'bom_cleanse',
}

const transformOptions: Array<{ value: TransformFn, label: string }> = [
  { value: '', label: '无转换' },
  { value: 'trim', label: 'trim 去空格' },
  { value: 'upper', label: 'upper 转大写' },
  { value: 'lower', label: 'lower 转小写' },
  { value: 'toNumber', label: 'toNumber 转数字' },
  { value: 'dictMap', label: 'dictMap 字典映射' },
]

const defaultScope = getDefaultIntegrationScope()
const scope = reactive({
  tenantId: defaultScope.tenantId,
  workspaceId: defaultScope.workspaceId,
})
const workspaceInput = computed({
  get: () => scope.workspaceId || '',
  set: (value: string) => {
    scope.workspaceId = value.trim() || null
  },
})

const adapters = ref<IntegrationAdapterMetadata[]>([])
const systems = ref<WorkbenchExternalSystem[]>([])
const showAdvancedConnectors = ref(false)
const inventoryExpanded = ref(false)
const sourceSystemId = ref('')
const targetSystemId = ref('')
const sourceObjects = ref<IntegrationSystemObject[]>([])
const targetObjects = ref<IntegrationSystemObject[]>([])
const stagingDescriptors = ref<IntegrationStagingDescriptor[]>([])
const sourceObjectName = ref('')
const targetObjectName = ref('')
const stagingSheetId = ref('')
const sourceSchema = ref<IntegrationObjectSchema>({ object: '', fields: [] })
const sourceSchemaSystemId = ref('')
const targetSchema = ref<IntegrationObjectSchema>({ object: '', fields: [] })
const mappings = ref<EditableMapping[]>([])
const sourceFieldOptions = computed<SourceFieldOption[]>(() => sourceSchema.value.fields
  .map((field) => {
    const value = field.name.trim()
    if (!value) return null
    return {
      value,
      label: field.label ? `${field.label} · ${value}` : value,
      type: typeof field.type === 'string' ? field.type : '',
      stale: false,
    }
  })
  .filter((item): item is SourceFieldOption => item !== null))
const hasSourceFieldOptions = computed(() => sourceFieldOptions.value.length > 0)
const sourceFieldOptionValues = computed(() => new Set(sourceFieldOptions.value.map((option) => option.value)))
const sourceSchemaMatchesSelection = computed(() => Boolean(
  sourceSystemId.value
  && sourceObjectName.value
  && sourceSchemaSystemId.value === sourceSystemId.value
  && sourceSchema.value.object === sourceObjectName.value,
))
const previewText = ref('尚未生成预览')
// DF-T1.5: read-only provenance summary derived from a DF-T1 targetPayloadPreview (null = nothing to show).
const previewProvenance = ref<ReturnType<typeof summarizeFieldProvenance>>(null)
const pipelineResultText = ref('尚未执行')
const lastDryRunResult = ref<IntegrationPipelineRunResult | null>(null)
const runningExternalWrite = ref<'dry-run' | 'apply' | ''>('')
const externalWriteDryRunResult = ref<IntegrationExternalWriteDryRunResult | null>(null)
const externalWriteApplyResult = ref<IntegrationExternalWriteApplyResult | null>(null)
const externalWriteAcceptReview = ref(false)
const externalWriteAcceptCleanup = ref(false)
const tableActions = ref<IntegrationTableActionMetadata[]>([])
const selectedTableActionId = ref('')
const tableActionProjectNo = ref('')
const runningTableAction = ref<'dry-run' | 'apply' | ''>('')
const tableActionDryRunResult = ref<IntegrationTableActionDryRunResult | null>(null)
const tableActionApplyResult = ref<IntegrationTableActionApplyResult | null>(null)
const tableActionAcceptManualConfirmHold = ref(false)
const tableActionAcceptDuplicateResolution = ref(false)
const tableActionDuplicatePolicyDrafts = ref<Record<string, string>>({})
const tableActionDuplicateRunPolicies = ref<Record<string, string>>({})
const tableActionTableScopePolicies = ref<IntegrationTableActionConflictPolicyResult | null>(null)
const tableActionConflictPolicySaving = ref('')
const tableActionConflictPolicyDirty = ref(false)
const stockPreparationTargetBaseId = ref('')
const stockPreparationTargetRunning = ref<'readiness' | 'ensure' | ''>('')
const stockPreparationTargetResult = ref<IntegrationStockPreparationTargetReadinessResult | null>(null)
let stockPreparationTargetRequestId = 0
const stockPreparationOptionSyncText = ref('')
const stockPreparationOptionSyncResult = ref<IntegrationStockPreparationOptionSyncResult | null>(null)
const syncingStockPreparationOptions = ref(false)
const pipelineRuns = ref<IntegrationPipelineRun[]>([])
const deadLetters = ref<IntegrationDeadLetter[]>([])
// IU-1 (RATIFIED addendum): the raw `errorMessage` free-text field must NEVER reach the DOM — it is
// scrubbed for secret-shaped values only at dead-letter *write* time (see
// plugins/plugin-integration-core/lib/dead-letter.cjs scrubSecretStringValue), so rendering it here would
// be a leak-hole. The humanized label (generic-unknown fallback for unregistered codes) is the prominent
// text; the raw `errorCode` (a registered, values-free vocabulary, safe to show) stays available in a
// demoted/secondary spot for expert troubleshooting.
function deadLetterErrorLabel(deadLetter: IntegrationDeadLetter): string {
  return integrationErrorCodeDisplayLabel(deadLetter.errorCode, locale.value)
}
function deadLetterErrorHint(deadLetter: IntegrationDeadLetter): string | null {
  return integrationErrorCodeHint(deadLetter.errorCode, locale.value)
}
const expandedRunIds = ref<Set<string>>(new Set())
// SC-04 (read-only): single-run detail dialog state. `runDetailId` doubles as the open/closed
// flag ('' = closed) so there is exactly ONE source of truth for "which run is open" — a separate
// boolean could disagree with the id after a fast open→open→close sequence. The fetched run is
// kept apart from `pipelineRuns` so a refresh of the list never silently rewrites the open dialog.
const runDetailId = ref('')
const runDetailLoading = ref(false)
const runDetailError = ref('')
const runDetail = ref<IntegrationPipelineRun | null>(null)
// Monotonic request token: a second 详情 click while the first GET is still in flight must not let
// the slower answer paint over the newer one.
let runDetailRequestId = 0
// Q4b (read-only): auto-refresh the open dialog while the run is still non-terminal, so an
// operator watching a running/pending pipeline sees status/metrics move without manually
// re-clicking 详情. `runDetailPolling` is the label's source of truth — it tracks whether a
// timer is actually armed, not just "the dialog is open" (a terminal run's dialog stays open
// with the timer stopped). The timer itself lives OUTSIDE Vue reactivity (a plain `let`), same
// discipline as `workbenchSectionObserver` above: a ref would re-run watchers for no reason and
// a stray IntersectionObserver-style leak is exactly the class of bug `onBeforeUnmount` guards.
const RUN_DETAIL_POLL_MS = 5000
const runDetailPolling = ref(false)
let runDetailPollTimer: ReturnType<typeof setInterval> | null = null
// #5950 review N1: set once in onBeforeUnmount. After that no response, however late, may arm a
// new interval — the component that would clear it is already gone.
let runDetailDisposed = false
// #5950 review N2: loading ownership is per request, not "whoever holds the newest token". Each
// loading-showing read (openRunDetail, manual refresh) adds its own token here and removes it in
// its own `finally`, unconditionally; `runDetailLoading` is true exactly while one is pending. A
// newer background tick may still supersede the manual read's DATA (the newest answer wins), but
// it can no longer strand the loading flag the manual read owns.
const runDetailLoadingOwners = new Set<number>()
function releaseRunDetailLoading(requestId: number): void {
  runDetailLoadingOwners.delete(requestId)
  runDetailLoading.value = runDetailLoadingOwners.size > 0
}
// Mirrors plugin-integration-core/lib/pipelines.cjs TERMINAL_RUN_STATUSES verbatim (read there,
// not re-derived) — this list is the one place a pipeline run's lifecycle is authoritative, and a
// drift here would either poll forever past a finished run or stop refreshing one still running.
const TERMINAL_RUN_STATUSES = new Set(['succeeded', 'partial', 'failed', 'cancelled'])
function isTerminalRunStatus(status: string | null | undefined): boolean {
  return typeof status === 'string' && TERMINAL_RUN_STATUSES.has(status)
}
// Q4a (read-only): the open run's provenance timeline, from the per-run sub-route. Collapsed by
// default and fetched on first expand, so opening 详情 costs exactly ONE request unless the
// operator asks for the lineage. The three refs are cleared by closeRunDetail/openRunDetail along
// with the rest of the dialog state — a timeline must never outlive the run it belongs to.
const runProvenanceExpanded = ref(false)
const runProvenanceLoading = ref(false)
const runProvenanceError = ref('')
const runProvenanceEntries = ref<IntegrationProvenanceTimelineEntry[]>([])
let runProvenanceRequestId = 0
// f-prov200: the route answers ONE page (server default 200). These four refs carry what the last
// page disclosed about the rest of the timeline, and are only ever written together with
// runProvenanceEntries (applyRunProvenancePage), so the notice can never describe a different set
// of entries than the one on screen.
const runProvenanceTotal = ref<number | null>(null)
const runProvenanceTruncated = ref(false)
const runProvenanceNextCursor = ref<string | null>(null)
const runProvenanceLoadingMore = ref(false)
const runProvenanceLoadMoreError = ref('')
// DF-N2-3 (read-only): per-dead-letter cross-run provenance timeline, fetched lazily
// on expand by the row's idempotency key (rowId). No write/replay affordance here.
const expandedDeadLetterProvenanceIds = ref<Set<string>>(new Set())
const rowProvenanceByDeadLetterId = ref<Map<string, IntegrationProvenanceTimelineEntry[]>>(new Map())
const rowProvenanceLoadingIds = ref<Set<string>>(new Set())
const rowProvenanceErrorById = ref<Map<string, string>>(new Map())
const confirmReplayDeadLetterId = ref('')
const replayingDeadLetterId = ref('')
const statusMessage = ref('')
const statusKind = ref<'idle' | 'success' | 'error'>('idle')
const pipelineName = ref('')
const pipelineMode = ref<IntegrationPipelineMode>('manual')
const pipelineRunMode = ref<IntegrationPipelineMode>('manual')
const watermarkType = ref<WatermarkType>('updated_at')
const watermarkField = ref('updated_at')
const watermarkTiebreaker = ref('id')
const idempotencyFieldsText = ref('code')
const pipelineSampleLimit = ref('20')
const savedPipelineId = ref('')
const savingPipeline = ref(false)
const stagingProjectId = ref('')
const stagingBaseId = ref('')
const stagingOpenTargets = ref<IntegrationStagingOpenTarget[]>([])
const stagingInstallResultText = ref('')
const installingStaging = ref(false)
const runningPipeline = ref<'dry-run' | 'run' | ''>('')
const observingPipeline = ref(false)
const allowSaveOnlyRun = ref(false)
const cleansedExportFormat = ref<ExportFormat>('csv')
const sampleRecordText = ref(JSON.stringify({
  code: ' mat-001 ',
  name: ' Bolt ',
  uom: 'EA',
  quantity: '2',
}, null, 2))
// DF-T1.5 reachability wire: optional payloadTemplate JSON. When filled, previewPayload sends the
// DF-T1 no-write preview shape so the backend returns targetPayloadPreview (provenance); empty = legacy.
const payloadTemplateText = ref('')
// DF-T3b dual-binding picker: per-domain staging-table binding (sheet half of from_reference_table
// resolution). Keyed by domain (the distinct from_reference_table domains the operator authored above).
const referenceMappingBindings = ref<Record<string, { systemId: string; object: string }>>({})
// DF-T2c: the authored fieldRules draft (from the read-only derive route, then edited via the
// authoring UI) + the gated fields it returns. previewPayload sends these (not a re-derive) when set.
const authoredFieldRules = ref<IntegrationFieldRule[]>([])
const authoredGatedFields = ref<string[]>([])
const derivingDraft = ref(false)
const deriveError = ref('')
const connectionDraft = reactive<ConnectionDraft>({
  id: '',
  name: '',
  kind: '',
  role: 'source',
  status: 'active',
  configText: '{}',
  capabilitiesText: '{}',
  connectionId: '',
  dataSourceObject: '',
})
const connectionDraftMode = ref<'new' | 'edit' | 'copy'>('new')
// The status the edit form was filled with; null for a connection that does not exist yet. A save names the
// status only when the user changed it here, so an older form cannot undo somebody else's 停用 / 启用.
const connectionDraftLoadedStatus = ref<WorkbenchExternalSystem['status'] | null>(null)
const savingConnectionDraft = ref(false)
const deletingConnectionId = ref('')

// C2b — read-only data-source bridge connection (kind 'data-source:sql-readonly'): a structured
// picker that references an existing /data-sources connection by id (never copies credentials).
const DATA_SOURCE_BRIDGE_KIND = 'data-source:sql-readonly'
const K3_WISE_SQLSERVER_KIND = 'erp:k3-wise-sqlserver'
const PLM_APPROVAL_AUTOMATION_FEATURE_KEY = 'approval_automation'
const PLM_BOM_MULTITABLE_FEATURE_KEY = 'bom_multitable'
const bridgeDataSources = ref<DataSourceListItem[]>([])
const bridgeDataSourcesError = ref('')
const bridgeDataSourcesLoaded = ref(false)
const bridgeDataSourceObjectOptions = ref<BridgeDataSourceObjectOption[]>([])
const bridgeDataSourceObjectsLoading = ref(false)
const bridgeDataSourceObjectsError = ref('')
let bridgeDataSourceObjectRequestId = 0
// F04 — the LIST read's own ticket, the same shape `bridgeDataSourceObjectRequestId` gives the
// schema read below. Two loads can be in flight at once (a panel change refreshes while the
// picker's first-open load is still out), and without a ticket the slower one wins by landing
// last — painting the pre-change list over the post-change one.
let bridgeDataSourcesRequestId = 0
const plmCapabilitiesBySystemId = ref<Record<string, PlmIntegrationCapabilitiesResult>>({})
const plmCapabilitiesLoadingSystemIds = ref<Set<string>>(new Set())
const isDataSourceBridgeKind = computed(() => connectionDraft.kind === DATA_SOURCE_BRIDGE_KIND)

async function loadBridgeDataSources(): Promise<void> {
  if (bridgeDataSourcesLoaded.value) return
  const requestId = ++bridgeDataSourcesRequestId
  try {
    const list = await listDataSources()
    // Superseded by a newer load — drop this answer entirely (list AND the loaded flag), so the
    // newer one decides what the picker shows and whether it is allowed to short-circuit.
    if (requestId !== bridgeDataSourcesRequestId) return
    bridgeDataSources.value = list
    bridgeDataSourcesLoaded.value = true
  } catch (error) {
    // Same rule for the failure: a stale error must not overwrite a newer attempt's state.
    if (requestId !== bridgeDataSourcesRequestId) return
    bridgeDataSourcesError.value = formatWorkbenchConnectionError(error, 'bridge-data-sources')
  }
}

// The embedded 外接数据源 panel (IntegrationConnectionSection) just created / updated / rotated
// / deleted a source, so the picker's cached list is stale. `bridgeDataSourcesLoaded` is a
// first-open optimisation, NOT a refresh policy — clear it so this reload actually happens,
// and clear the previous attempt's error so a recovered load stops rendering a dead message.
async function refreshBridgeDataSourcesAfterPanelChange(): Promise<void> {
  bridgeDataSourcesLoaded.value = false
  bridgeDataSourcesError.value = ''
  await loadBridgeDataSources()
  pruneConnectionDraftDataSourceReference()
}

/**
 * 终审 (2026-09-09) — the panel above can also DELETE the very source the draft below references.
 * Refreshing the list alone left the draft pointing at an id that no longer exists: the picker
 * still SHOWED the deleted name (the <select> keeps a value with no matching <option>) while the
 * object list underneath it was whatever the dead source had returned. Saving that draft would
 * post a dangling connectionId and fail at the server with a 「不存在」 the operator has no way
 * to connect to what they just did.
 *
 * So: clear the reference AND its object selection, and cancel any in-flight schema read
 * (clearBridgeDataSourceObjects bumps the object ticket). `canSaveConnectionDraft` then reads
 * false on its own — no separate save-time rule to keep in sync.
 */
function pruneConnectionDraftDataSourceReference(): void {
  // Only ever act on a list this page actually re-read. A FAILED reload keeps the previous list
  // and sets an error (loadBridgeDataSources above), and throwing away an operator's draft on the
  // strength of a read that did not land would be a worse bug than the one this fixes.
  if (!bridgeDataSourcesLoaded.value) return
  const referenced = connectionDraft.connectionId.trim()
  if (!referenced) return
  if (bridgeDataSources.value.some((item) => item.id === referenced)) return
  connectionDraft.connectionId = ''
  connectionDraft.dataSourceObject = ''
  clearBridgeDataSourceObjects()
  // Values-free: names the situation, not the deleted source's id/host/credentials.
  setStatus('草稿引用的外接数据源已不在列表里（已删除或不可见），已清空 connectionId 与对象选择；请重新选一个数据源。', 'error')
}

// Lazy: only fetch the data-source list when the operator actually picks the bridge kind.
watch(() => connectionDraft.kind, (kind) => {
  if (kind === DATA_SOURCE_BRIDGE_KIND) {
    void loadBridgeDataSources()
    if (connectionDraft.connectionId.trim()) void loadBridgeDataSourceObjects(connectionDraft.connectionId)
  } else {
    clearBridgeDataSourceObjects()
  }
})

function qualifiedBridgeObjectName(item: DataSourceTableInfo): string {
  const name = String(item.name || '').trim()
  const schema = typeof item.schema === 'string' ? item.schema.trim() : ''
  if (!name) return ''
  if (!schema || name.includes('.')) return name
  return `${schema}.${name}`
}

/**
 * 「N 列」只有在真的读过列时才允许显示。GET /api/data-sources/:id/schema 默认只列名字
 * (SchemaInfo.detail==='list' / 每项 columnsLoaded===false),`columns` 是空数组 BY
 * CONSTRUCTION;把 `[]` 当成 length=0 会把「没读」显示成「这张表没有字段」——错信息,
 * 不是慢信息。返回 null 时下面两个消费点走的是既有的「不显示列数」分支。
 */
function bridgeObjectColumnCount(item: DataSourceTableInfo, detail?: DataSourceSchemaInfo['detail']): number | null {
  if (item.columnsLoaded === false || detail === 'list') return null
  return Array.isArray(item.columns) ? item.columns.length : null
}

function bridgeObjectLabel(item: DataSourceTableInfo, kind: 'table' | 'view', detail?: DataSourceSchemaInfo['detail']): string {
  const value = qualifiedBridgeObjectName(item)
  const prefix = kind === 'view' ? '视图' : '表'
  const columnCount = bridgeObjectColumnCount(item, detail)
  return columnCount === null ? `${prefix} · ${value}` : `${prefix} · ${value} · ${columnCount} 列`
}

function buildBridgeObjectOptions(
  tables: DataSourceTableInfo[] | undefined,
  kind: 'table' | 'view',
  detail?: DataSourceSchemaInfo['detail'],
): BridgeDataSourceObjectOption[] {
  return (Array.isArray(tables) ? tables : [])
    .map((item) => {
      const value = qualifiedBridgeObjectName(item)
      if (!value) return null
      return {
        value,
        label: bridgeObjectLabel(item, kind, detail),
        kind,
        columnCount: bridgeObjectColumnCount(item, detail),
      }
    })
    .filter((item): item is BridgeDataSourceObjectOption => item !== null)
}

async function loadBridgeDataSourceObjects(connectionId: string): Promise<void> {
  const id = connectionId.trim()
  const requestId = ++bridgeDataSourceObjectRequestId
  bridgeDataSourceObjectOptions.value = []
  bridgeDataSourceObjectsError.value = ''
  if (!id) {
    bridgeDataSourceObjectsLoading.value = false
    return
  }
  bridgeDataSourceObjectsLoading.value = true
  try {
    const schema = await getDataSourceSchema(id)
    if (requestId !== bridgeDataSourceObjectRequestId || connectionDraft.connectionId.trim() !== id) return
    bridgeDataSourceObjectOptions.value = [
      ...buildBridgeObjectOptions(schema.tables, 'table', schema.detail),
      ...buildBridgeObjectOptions(schema.views, 'view', schema.detail),
    ]
  } catch (error) {
    if (requestId !== bridgeDataSourceObjectRequestId || connectionDraft.connectionId.trim() !== id) return
    bridgeDataSourceObjectsError.value = formatWorkbenchConnectionError(error, 'bridge-schema')
  } finally {
    if (requestId === bridgeDataSourceObjectRequestId) bridgeDataSourceObjectsLoading.value = false
  }
}

function clearBridgeDataSourceObjects(): void {
  bridgeDataSourceObjectRequestId += 1
  bridgeDataSourceObjectOptions.value = []
  bridgeDataSourceObjectsLoading.value = false
  bridgeDataSourceObjectsError.value = ''
}

function onBridgeDataSourceChange(): void {
  connectionDraft.dataSourceObject = ''
  void loadBridgeDataSourceObjects(connectionDraft.connectionId)
}

function buildDataSourceBridgeConfig(): Record<string, unknown> {
  const object = connectionDraft.dataSourceObject.trim()
  // Only the semantic object config — the data_sources reference is sent as top-level connectionId.
  // NO credentials are ever entered for this kind.
  //
  // This picker renders the connection's object config key; a stored bridge can carry more
  // (config.schema, a lookupProjection, paging hints). The registry treats a supplied config as a
  // PATCH, so the keys absent here are preserved rather than erased — which is what stops a rename
  // from silently dropping config.schema. The corollary is that this object must NAME every key it
  // means to control: `object` is emitted even when empty, because omitting it would now read as
  // "keep the stored one" instead of "there is no object selected".
  return {
    object: object || null,
  }
}

function bridgeConfigString(config: unknown, key: string): string {
  const value = config && typeof config === 'object' ? (config as Record<string, unknown>)[key] : undefined
  return typeof value === 'string' ? value : ''
}

function bridgeDataSourceIdForSystem(system: WorkbenchExternalSystem | null): string {
  if (hasFeature('multiOrgStrict') || !system || system.kind !== DATA_SOURCE_BRIDGE_KIND) return ''
  return (system.connectionId || bridgeConfigString(system.config, 'dataSourceId')).trim()
}

function prunePlmCapabilities(systemList: WorkbenchExternalSystem[]): void {
  const ids = new Set(systemList.map((system) => system.id))
  plmCapabilitiesBySystemId.value = Object.fromEntries(
    Object.entries(plmCapabilitiesBySystemId.value).filter(([systemId]) => ids.has(systemId)),
  )
}

function setPlmCapabilitiesLoading(systemId: string, loading: boolean): void {
  const next = new Set(plmCapabilitiesLoadingSystemIds.value)
  if (loading) {
    next.add(systemId)
  } else {
    next.delete(systemId)
  }
  plmCapabilitiesLoadingSystemIds.value = next
}

async function refreshPlmCapabilitiesForSystem(system: WorkbenchExternalSystem | null): Promise<void> {
  const dataSourceId = bridgeDataSourceIdForSystem(system)
  if (!system || !dataSourceId) return
  const cached = plmCapabilitiesBySystemId.value[system.id]
  if (cached?.data_source_id === dataSourceId || plmCapabilitiesLoadingSystemIds.value.has(system.id)) return
  setPlmCapabilitiesLoading(system.id, true)
  try {
    const result = await getPlmDataSourceCapabilities(dataSourceId)
    plmCapabilitiesBySystemId.value = {
      ...plmCapabilitiesBySystemId.value,
      [system.id]: result,
    }
  } catch {
    plmCapabilitiesBySystemId.value = {
      ...plmCapabilitiesBySystemId.value,
      [system.id]: { data_source_id: dataSourceId, available: false, reason: 'unavailable' },
    }
  } finally {
    setPlmCapabilitiesLoading(system.id, false)
  }
}

const adapterMetadataByKind = computed(() => new Map(adapters.value.map((adapter) => [adapter.kind, adapter])))
const inventorySummary = computed(() => `已配置连接 ${systems.value.length} 个（可编辑 / 复制 / 停用 / 删除） · ${adapters.value.length} 个适配器 · ${stagingDescriptors.value.length} 个 staging 表`)
const visibleAdapters = computed(() => adapters.value.filter((adapter) => showAdvancedConnectors.value || !adapter.advanced))
const connectionDraftAdapterOptions = computed(() => {
  const options = [...visibleAdapters.value]
  if (connectionDraft.kind && !options.some((adapter) => adapter.kind === connectionDraft.kind)) {
    const selectedHiddenAdapter = adapterMetadataByKind.value.get(connectionDraft.kind)
    if (selectedHiddenAdapter) options.push(selectedHiddenAdapter)
  }
  return options
})
const hiddenAdvancedSystemCount = computed(() => systems.value.filter((system) => isAdvancedSystem(system)).length)
const visibleSystems = computed(() => systems.value.filter((system) => showAdvancedConnectors.value || !isAdvancedSystem(system)))
const sourceSystems = computed(() => visibleSystems.value.filter((system) => canUseSystemForSide(system, 'source')))
const targetSystems = computed(() => visibleSystems.value.filter((system) => canUseSystemForSide(system, 'target')))
// DF-T3b dual-binding picker: only metasheet:staging systems may back a mapping sheet (matches the
// route's P1 staging-kind guard); the picker shows their NAMES so the operator never types a systemId.
const stagingSystems = computed(() => systems.value.filter((system) => system.kind === 'metasheet:staging'))
// the distinct from_reference_table domains the operator authored — the picker binds exactly these
// (a binding for a domain no longer authored is dropped at send time).
const referenceMappingDomains = computed(() => {
  const seen = new Set<string>()
  for (const rule of authoredFieldRules.value) {
    if (rule.sourceType === 'from_reference_table' && typeof rule.domain === 'string' && rule.domain) seen.add(rule.domain)
  }
  return [...seen]
})
const runnableSourceSystems = computed(() => sourceSystems.value.filter((system) => !isSourceOptionDisabled(system)))
const hasRunnableSourceSystem = computed(() => runnableSourceSystems.value.length > 0)
const selectedTargetObject = computed(() => targetObjects.value.find((object) => object.name === targetObjectName.value) || null)
const selectedSourceSystem = computed(() => systems.value.find((system) => system.id === sourceSystemId.value) || null)
const selectedTargetSystem = computed(() => systems.value.find((system) => system.id === targetSystemId.value) || null)
const selectedStagingDescriptor = computed(() => stagingDescriptors.value.find((descriptor) => descriptor.id === stagingSheetId.value) || null)
const selectedSourcePlmDataSourceId = computed(() => bridgeDataSourceIdForSystem(selectedSourceSystem.value))
const selectedSourcePlmCapabilities = computed(() => (
  selectedSourceSystem.value ? plmCapabilitiesBySystemId.value[selectedSourceSystem.value.id] || null : null
))
const selectedSourcePlmCapabilitiesLoading = computed(() => (
  Boolean(selectedSourceSystem.value && plmCapabilitiesLoadingSystemIds.value.has(selectedSourceSystem.value.id))
))
const sourceConnectionStatus = computed(() => selectedSourceSystem.value?.status || 'inactive')
const targetConnectionStatus = computed(() => selectedTargetSystem.value?.status || 'inactive')
const sourceConnectionLabel = computed(() => connectionStatusLabel(selectedSourceSystem.value))
const targetConnectionLabel = computed(() => connectionStatusLabel(selectedTargetSystem.value))
const sourceRuntimeBlocker = computed(() => runtimeBlockerForSystem(selectedSourceSystem.value))
// G10: is the target this run would push to inside the permanent K3 external-write fence?
//
// Read off the SELECTED target system's kind — the same fact the server fence checks — so the answer
// tracks the dropdown rather than a saved pipeline the operator may not be looking at. No target
// selected => false => the pre-G10 rendering, unchanged. This never gates a REQUEST (the runtime fence
// does that, at four layers); it only stops the UI offering a push that is refused by design.
const targetWriteFenced = computed(() => isK3ExternalWriteTargetKind(selectedTargetSystem.value?.kind))
const k3WebApiReadGateNotice = computed(() => {
  const targetOnlyK3WebApi = visibleSystems.value.some((system) => system.kind === 'erp:k3-wise-webapi' && canWriteToSystem(system) && !canReadFromSystem(system))
  if (!targetOnlyK3WebApi) return ''
  return '当前 K3 WISE WebAPI 连接只登记在目标侧，但 K3 目标永久只读、不写回（只读·永不写入）；来源侧请使用 staging 多维表、SQL 只读通道或其他可读连接。K3 WebAPI read/list runtime 仍等待客户 GATE 样例。'
})
const sourceSelectorExplanation = computed(() => {
  if (k3WebApiReadGateNotice.value) {
    return '这里显示已保存且具备读取能力的连接，不是全部 adapter。K3 目标永久只读、不写回（只读·永不写入）；读取 K3 可用 SQL 只读通道、staging 多维表或其他可读连接。'
  }
  return '这里显示已保存且具备读取能力的连接，不是全部 adapter。若只看到目标系统，请先创建 staging 来源或启用可读连接。'
})
const targetSelectorExplanation = computed(() => {
  // G10: the fence predicate, not a WebAPI-kind literal — the sqlserver sibling is banned too, and this
  // branch used to tell an operator that the one target they had was writable.
  if (targetSystems.value.length === 1 && isK3ExternalWriteTargetKind(targetSystems.value[0]?.kind)) {
    return '当前只登记了 K3 目标连接，而 K3 目标永久只读、不写回（只读·永不写入）。请创建清洗表后把 MetaSheet 多维表设为目标输出，或 dry-run 后导出清洗结果。'
  }
  return '这里显示已保存且具备写入能力的连接。K3 目标永久只读、不提供 Save-only 写回；其余目标的 Save-only 推送仍需显式勾选，不会自动 Submit / Audit。'
})
const selectedApprovalAutomationFeature = computed<PlmIntegrationCapabilityFeature | null>(() => {
  const result = selectedSourcePlmCapabilities.value
  if (!result?.available) return null
  const feature = result.manifest.features[PLM_APPROVAL_AUTOMATION_FEATURE_KEY]
  return feature && typeof feature === 'object' ? feature : null
})
const selectedPlmApprovalCapabilityEntry = computed<PlmApprovalCapabilityEntry | null>(() => {
  if (!selectedSourcePlmDataSourceId.value) return null
  if (selectedSourcePlmCapabilitiesLoading.value && !selectedSourcePlmCapabilities.value) {
    return {
      state: 'loading',
      badge: '检测中',
      title: '正在读取 PLM 能力',
      detail: '能力清单只用于界面降级提示，不作为授权来源。',
      apiVersion: '',
      actionStatus: '',
    }
  }
  const feature = selectedApprovalAutomationFeature.value
  if (feature?.supported !== true) return null
  const apiVersion = typeof feature.api_version === 'string' && feature.api_version.trim() ? feature.api_version.trim() : 'v1'
  const actionStatus = typeof feature.action_status === 'string' && feature.action_status.trim() ? feature.action_status.trim() : ''
  if (feature.entitled === true) {
    return {
      state: 'enabled',
      badge: '可用',
      title: 'ECO 审批自动化',
      detail: actionStatus === 'stubbed'
        ? '已开通；notify 当前仍是占位动作，不代表真实钉钉派发。'
        : '已开通；可按 PLM 能力清单显示审批自动化入口。',
      apiVersion,
      actionStatus,
    }
  }
  // V1.1 pilot: approval_automation has no execution engine yet (action_status "stubbed").
  // Do NOT show an UPGRADE CTA that would over-promise an automation product to an unentitled
  // external pilot. The entitled/'enabled' entry above stays (it honestly tells a buyer that
  // notify is still a placeholder). Self-correcting: once the engine ships, action_status changes
  // away from "stubbed" and this upgrade entry returns.
  if (actionStatus === 'stubbed') return null
  return {
    state: 'upgrade',
    badge: '可升级',
    title: '升级审批自动化',
    detail: '当前租户尚未开通 approval_automation；前端只显示升级入口，真实授权仍由 PLM license 判定。',
    apiVersion,
    actionStatus,
  }
})
const selectedBomMultitableFeature = computed<PlmIntegrationCapabilityFeature | null>(() => {
  const result = selectedSourcePlmCapabilities.value
  if (!result?.available) return null
  const feature = result.manifest.features[PLM_BOM_MULTITABLE_FEATURE_KEY]
  return feature && typeof feature === 'object' ? feature : null
})
// ECO Phase 3: advisory pre-gate for the locked-BOM ECO-revision CTA. True iff the provider's
// capabilities manifest advertises bom_eco_revision as supported + entitled AND its actions
// include eco_revision_intent (Phase-0 Lock 3: availability discovery is the advisory, never
// the error payload). Advisory only — the relay + provider re-gate authoritatively.
const selectedPlmBomEcoIntentEnabled = computed<boolean>(() => {
  const result = selectedSourcePlmCapabilities.value
  if (!result?.available) return false
  const feature = result.manifest.features.bom_eco_revision
  if (!feature || typeof feature !== 'object') return false
  if (feature.supported !== true || feature.entitled !== true) return false
  const actions = Array.isArray(feature.actions) ? feature.actions : []
  return actions.includes('eco_revision_intent')
})
const selectedPlmBomMultitableCapabilityEntry = computed<PlmBomCapabilityEntry | null>(() => {
  if (!selectedSourcePlmDataSourceId.value) return null
  if (selectedSourcePlmCapabilitiesLoading.value && !selectedSourcePlmCapabilities.value) {
    return { state: 'loading', badge: '检测中', title: '正在读取 PLM 能力', detail: '能力清单只用于界面降级提示，不作为授权来源。', apiVersion: '' }
  }
  const feature = selectedBomMultitableFeature.value
  // not supported (old PLM / unlit) -> hide the entry entirely (graceful degradation)
  if (feature?.supported !== true) return null
  const apiVersion = typeof feature.api_version === 'string' && feature.api_version.trim() ? feature.api_version.trim() : 'v1'
  if (feature.entitled === true) {
    return {
      state: 'enabled',
      badge: '可用',
      title: 'BOM 多维表 Review',
      detail: '已开通；可加载某个 Part 的只读 BOM review 表（受治理快照，不可写回）。',
      apiVersion,
    }
  }
  return {
    state: 'upgrade',
    badge: '可升级',
    title: '升级 BOM Review',
    detail: '当前租户尚未开通 bom_multitable；前端只显示升级入口，真实授权仍由 PLM license 判定。',
    apiVersion,
  }
})
const sqlChannelDisabledHint = computed(() => {
  const sqlBlockers = systems.value
    .filter((system) => system.kind === K3_WISE_SQLSERVER_KIND)
    .map((system) => runtimeBlockerForSystem(system))
    .filter(Boolean)
  if (sqlBlockers.some((blocker) => blocker.includes('SQLSERVER_EXECUTOR_MISSING'))) {
    return '高级 SQL 通道未启用 / SQLSERVER_EXECUTOR_MISSING / 需要部署侧注入 queryExecutor。已有 SQL 连接配置会保留但暂不能作为 Dry-run 来源。'
  }
  if (sqlBlockers.some((blocker) => blocker.includes('SQLSERVER_TEST_FAILED'))) {
    return 'PLM SQL source 连接测试失败（SQLSERVER_TEST_FAILED）；表内已有数据或对象元数据不等于 live source 已就绪，暂不能作为 Dry-run 来源。'
  }
  return sqlBlockers.length > 0 ? 'SQL 只读来源当前未就绪；请先通过连接测试与样本预览，再作为 Dry-run 来源。' : ''
})
const connectionDraftTitle = computed(() => {
  if (connectionDraftMode.value === 'edit') return `编辑连接${connectionDraft.id ? `：${connectionDraft.id}` : ''}`
  if (connectionDraftMode.value === 'copy') return '复制为新连接'
  return '新增 / 编辑连接草稿'
})
const connectionDraftAdapter = computed(() => adapterMetadataByKind.value.get(connectionDraft.kind) || null)
const connectionDraftDuplicateWarning = computed(() => {
  const name = connectionDraft.name.trim()
  const duplicatesByName = systems.value.filter((system) => system.id !== connectionDraft.id && name && system.name.trim().toLowerCase() === name.toLowerCase())
  if (duplicatesByName.length > 0) {
    return `已有同名连接：${duplicatesByName.map((system) => system.id).join('、')}。请改名，避免业务人员选错来源/目标。`
  }
  const duplicatesByKindRole = systems.value.filter((system) => (
    system.id !== connectionDraft.id
    && connectionDraft.kind
    && system.kind === connectionDraft.kind
    && system.role === connectionDraft.role
  ))
  if (duplicatesByKindRole.length > 0) {
    return `已有同类型同角色连接：${duplicatesByKindRole.map((system) => system.name).join('、')}。如果是同一物理系统，请在名称中标明协议、数据集或用途。`
  }
  return ''
})
const connectionDraftRoleWarning = computed(() => {
  if (!connectionDraft.kind || !connectionDraftAdapter.value) return ''
  if (connectionDraft.role === 'source' && !adapterSupportsSide(connectionDraft.kind, 'source')) {
    return `${connectionDraftAdapter.value.label} 当前 adapter metadata 不支持 source/read；不会出现在数据源下拉框。`
  }
  if (connectionDraft.role === 'target' && !adapterSupportsSide(connectionDraft.kind, 'target')) {
    return `${connectionDraftAdapter.value.label} 当前 adapter metadata 不支持 target/upsert；不会出现在目标下拉框。`
  }
  if (connectionDraft.role === 'bidirectional' && (!adapterSupportsSide(connectionDraft.kind, 'source') || !adapterSupportsSide(connectionDraft.kind, 'target'))) {
    return `${connectionDraftAdapter.value.label} 当前不是完整双向 adapter；请拆成 source / target 两条逻辑连接。`
  }
  return ''
})
const connectionDraftJsonError = computed(() => {
  try {
    const config = parseConnectionDraftJson(connectionDraft.configText, 'config JSON')
    const capabilities = parseConnectionDraftJson(connectionDraft.capabilitiesText, 'capabilities JSON')
    if (hasUnsafeConnectionDraftSecret(config) || hasUnsafeConnectionDraftSecret(capabilities)) {
      return '连接草稿不能包含 password、token、secret、api_key、authorization 或 URL query secret；凭证请留在系统预设向导 / 后端凭证库。'
    }
    if (connectionDraft.configText.includes('<redacted>') || connectionDraft.capabilitiesText.includes('<redacted>')) {
      return '草稿包含 <redacted> 占位，不能直接保存覆盖原连接；请回系统预设向导重新填写凭证或清理该字段。'
    }
    return ''
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
})
const canSaveConnectionDraft = computed(() => {
  // The bridge kind requires BOTH a picked data source AND an object (table/view) — without the
  // object the source is not readable. C4-1 requires the object to come from the schema-backed
  // dropdown; loading/error/empty schema states fail closed instead of accepting a manual string.
  if (isDataSourceBridgeKind.value) {
    const selectedObject = connectionDraft.dataSourceObject.trim()
    const knownObject = bridgeDataSourceObjectOptions.value.some((item) => item.value === selectedObject)
    if (!connectionDraft.connectionId.trim() || !selectedObject || bridgeDataSourceObjectsLoading.value || bridgeDataSourceObjectsError.value || !knownObject) return false
  }
  return Boolean(
    connectionDraft.name.trim()
    && connectionDraft.kind
    && !connectionDraftRoleWarning.value
    && (isDataSourceBridgeKind.value || !connectionDraftJsonError.value),
  )
})
const selectedBridgeObjectSummary = computed(() => {
  if (!isDataSourceBridgeKind.value || !connectionDraft.dataSourceObject.trim()) return ''
  const option = bridgeDataSourceObjectOptions.value.find((item) => item.value === connectionDraft.dataSourceObject.trim())
  if (!option) return ''
  const kindLabel = option.kind === 'view' ? '视图' : '表'
  return option.columnCount === null ? `${kindLabel} · 仅保存对象名，不保存行数据。` : `${kindLabel} · ${option.columnCount} 列 · 仅保存对象名，不保存行数据。`
})
const sourceDatasetTitle = computed(() => selectedObjectLabel('source') || '请选择来源数据集')
const targetDatasetTitle = computed(() => selectedObjectLabel('target') || '请选择目标数据集')
const sourceDatasetDescription = computed(() => selectedSourceSystem.value
  ? `${selectedSourceSystem.value.name} · ${sourceObjectName.value || '尚未加载对象'}`
  : '先选择一个可读取的数据源系统。')
const targetDatasetDescription = computed(() => selectedTargetSystem.value
  ? `${selectedTargetSystem.value.name} · ${targetObjectName.value || '尚未加载模板'}`
  : '先选择一个可写入的目标系统。')
const requiredTargetFieldCount = computed(() => targetSchema.value.fields.filter((field) => field.required === true).length)
const stagingOpenTargetById = computed(() => new Map(stagingOpenTargets.value.map((target) => [target.id, target])))
const stagingDatasetCards = computed<StagingDatasetCard[]>(() => stagingDescriptors.value.map((descriptor) => {
  const copy = stagingDatasetCopy[descriptor.id] || {
    area: '数据集',
    name: descriptor.name,
    description: '该 staging 多维表可作为清洗、观察或回写数据集。',
  }
  return {
    id: descriptor.id,
    name: copy.name || descriptor.name,
    area: copy.area,
    description: copy.description,
    fieldCount: Array.isArray(descriptor.fields) ? descriptor.fields.length : 0,
    openLink: stagingOpenTargetById.value.get(descriptor.id)?.openLink || '',
  }
}))
const observationSummary = computed(() => `${pipelineRuns.value.length} runs / ${deadLetters.value.length} open dead letters`)
const cleansedExportRows = computed(() => buildCleansedExportRows(lastDryRunResult.value))
const canExportCleansedResult = computed(() => cleansedExportRows.value.length > 0)
const dryRunEmptyPreviewNotice = computed(() => {
  if (!lastDryRunResult.value || !isDryRunEmptyPreview(lastDryRunResult.value)) return ''
  return 'Dry-run 成功，但本次没有可处理记录。可能是来源数据集为空或过滤条件过严。'
})
const cleansedExportSummary = computed(() => {
  if (cleansedExportRows.value.length === 0 && dryRunEmptyPreviewNotice.value) return 'Dry-run 成功但没有可导出记录；可能是来源数据集为空或过滤条件过严。'
  if (cleansedExportRows.value.length === 0) return '先运行 dry-run。导出只使用 dry-run preview，不会触发外部系统写入。'
  return `可导出 ${cleansedExportRows.value.length} 条 dry-run 清洗记录；内容来自已脱敏 preview。`
})
const sameSystemNotice = computed(() => {
  if (!sourceSystemId.value || sourceSystemId.value !== targetSystemId.value) return ''
  if (selectedSourceSystem.value?.role === 'bidirectional') {
    return 'same system, different business object：同一个双向连接可以作为来源和目标，但请选择不同业务对象避免误解为 loopback sync。'
  }
  return '同一连接同时作为来源和目标只支持 role=bidirectional 的外部系统。'
})
const protocolSplitNotice = computed(() => {
  const source = selectedSourceSystem.value
  const target = selectedTargetSystem.value
  if (!source || !target) return ''
  if (isK3WiseSystem(source) && isK3WiseSystem(target) && source.kind !== target.kind) {
    return '同一物理 K3 WISE 使用不同协议时，建议配置两条逻辑连接：SQL read channel 作为来源，WebAPI Save channel 作为目标。'
  }
  if (showAdvancedConnectors.value) {
    return '如果同一物理系统需要不同协议，请使用两条逻辑连接区分读取和写入职责。'
  }
  return ''
})
const isSqlReadonlySourceSelected = computed(() => selectedSourceSystem.value?.kind === DATA_SOURCE_BRIDGE_KIND)
const sourceReadOnlyBoundaryNotice = computed(() => {
  if (!isSqlReadonlySourceSelected.value) return ''
  return '当前来源是 SQL 只读通道：Payload 预览和 dry-run 只读取数据库源；Save-only 只写目标系统，不会写回该数据库连接。'
})
const showWatermarkConfig = computed(() => pipelineMode.value === 'incremental')
const watermarkConfigError = computed(() => {
  if (!showWatermarkConfig.value) return ''
  const field = watermarkField.value.trim()
  const tiebreaker = watermarkTiebreaker.value.trim()
  if (!field) return 'incremental 模式必须选择水位字段。'
  if (isSqlReadonlySourceSelected.value && (!sourceSchemaMatchesSelection.value || !hasSourceFieldOptions.value)) {
    return '请先加载当前来源 schema，再配置 SQL 增量水位字段。'
  }
  if (isSqlReadonlySourceSelected.value && hasSourceFieldOptions.value && !sourceFieldOptionValues.value.has(field)) {
    return '水位字段必须来自当前来源 schema。'
  }
  if (watermarkType.value === 'updated_at') {
    if (isSqlReadonlySourceSelected.value && !tiebreaker) return 'SQL 只读源的 updated_at 水位必须选择 tiebreaker，避免同一时间戳漏读。'
    if (tiebreaker && tiebreaker === field) return 'tiebreaker 不能和水位字段相同。'
    if (isSqlReadonlySourceSelected.value && hasSourceFieldOptions.value && tiebreaker && !sourceFieldOptionValues.value.has(tiebreaker)) {
      return 'tiebreaker 必须来自当前来源 schema。'
    }
  }
  return ''
})
const recommendedStagingSourceObject = computed(() => {
  const recommended = recommendedStagingSourceByTarget[targetObjectName.value]
  if (!recommended) return ''
  if (!stagingDescriptors.value.some((descriptor) => descriptor.id === recommended)) return ''
  return recommended
})
const stagingTargetMismatchNotice = computed(() => {
  if (selectedSourceSystem.value?.kind !== 'metasheet:staging') return ''
  const recommended = recommendedStagingSourceObject.value
  if (!recommended || !sourceObjectName.value || sourceObjectName.value === recommended) return ''
  const sourceLabel = stagingDatasetCopy[sourceObjectName.value]?.name || sourceObjectName.value
  const recommendedLabel = stagingDatasetCopy[recommended]?.name || recommended
  const targetLabel = selectedTargetObject.value?.label || targetObjectName.value
  return `当前目标模板「${targetLabel}」建议使用「${recommendedLabel}」作为来源；你选择的是「${sourceLabel}」，dry-run 可能成功但返回 0 条可处理记录。`
})
const hasMappingRules = computed(() => mappings.value.some((mapping) => mapping.sourceField.trim() && mapping.targetField.trim()))
const hasIdempotencyFields = computed(() => parseList(idempotencyFieldsText.value).length > 0)
const generatedPipelineName = computed(() => defaultPipelineName())
const savePipelineReadinessItems = computed(() => [
  {
    id: 'source-system',
    label: '选择数据源系统',
    ready: Boolean(sourceSystemId.value),
    detail: sourceSystemId.value ? '数据源系统已选择。' : '请选择已有数据源，或先创建 staging 多维表作为来源。',
  },
  {
    id: 'source-object',
    label: '选择来源数据集',
    ready: Boolean(sourceObjectName.value),
    detail: sourceObjectName.value || '加载来源对象后才能保存 pipeline。',
  },
  {
    id: 'target-system',
    label: '选择目标系统',
    ready: Boolean(targetSystemId.value),
    detail: targetSystemId.value ? '目标系统已选择。' : '请选择 K3 WebAPI、多维表或其他可写目标。',
  },
  {
    id: 'target-object',
    label: '选择目标数据集 / 模板',
    ready: Boolean(targetObjectName.value),
    detail: targetObjectName.value || '加载目标模板后才能生成 payload 或保存 pipeline。',
  },
  {
    id: 'source-target-pairing',
    label: '确认来源与目标匹配',
    ready: !stagingTargetMismatchNotice.value,
    detail: stagingTargetMismatchNotice.value || '来源数据集与目标模板匹配。',
  },
  {
    id: 'mapping',
    label: '配置清洗映射规则',
    ready: hasMappingRules.value,
    detail: hasMappingRules.value ? '至少一条 source -> target 映射已配置。' : '请先加载目标 schema 或手工新增映射。',
  },
  {
    id: 'idempotency',
    label: '填写幂等字段',
    ready: hasIdempotencyFields.value,
    detail: hasIdempotencyFields.value ? '幂等字段已填写。' : '例如 code 或 sourceId,revision。',
  },
  {
    id: 'watermark',
    label: '配置增量水位',
    ready: !watermarkConfigError.value,
    detail: watermarkConfigError.value || (showWatermarkConfig.value ? '增量水位配置已就绪。' : '非 incremental 模式不需要水位配置。'),
  },
])
const canSavePipeline = computed(() => savePipelineReadinessItems.value.every((item) => item.ready))
const savePipelineBlockedSummary = computed(() => {
  const missing = savePipelineReadinessItems.value.filter((item) => !item.ready)
  if (missing.length === 0) return '已满足保存条件。保存只写入 pipeline 配置，不调用外部系统。'
  return `还缺 ${missing.length} 项：${missing.map((item) => item.label).join('、')}`
})
const dryRunReadinessItems = computed(() => [
  {
    id: 'source-system',
    label: '选择可读取的数据源',
    ready: Boolean(sourceSystemId.value && selectedSourceSystem.value?.status === 'active' && !sourceRuntimeBlocker.value),
    detail: sourceRuntimeBlocker.value
      || (selectedSourceSystem.value && selectedSourceSystem.value.status !== 'active'
        ? connectionStatusLabel(selectedSourceSystem.value)
        : (sourceSystemId.value ? '数据源已选择且状态可用' : '还没有选择数据源；也可以先使用 K3 预设配置目标，再补来源。')),
  },
  {
    id: 'source-object',
    label: '选择来源数据集',
    ready: Boolean(sourceObjectName.value),
    detail: sourceObjectName.value || '加载来源对象后才能保存 pipeline。',
  },
  {
    id: 'target-system',
    label: '选择目标系统',
    ready: Boolean(targetSystemId.value && selectedTargetSystem.value?.status === 'active'),
    detail: selectedTargetSystem.value && selectedTargetSystem.value.status !== 'active'
      ? connectionStatusLabel(selectedTargetSystem.value)
      : (targetSystemId.value ? '目标系统已选择且状态可用' : '请选择 K3 WebAPI 或其他可写目标。'),
  },
  {
    id: 'target-object',
    label: '选择目标数据集 / 模板',
    ready: Boolean(targetObjectName.value),
    detail: targetObjectName.value || '加载目标模板后才能生成 payload 或保存 pipeline。',
  },
  {
    id: 'source-target-pairing',
    label: '确认来源与目标匹配',
    ready: !stagingTargetMismatchNotice.value,
    detail: stagingTargetMismatchNotice.value || '来源数据集与目标模板匹配。',
  },
  {
    id: 'mapping',
    label: '配置清洗映射规则',
    ready: hasMappingRules.value,
    detail: hasMappingRules.value ? '至少一条 source -> target 映射已配置。' : '请先加载目标 schema 或手工新增映射。',
  },
  {
    id: 'idempotency',
    label: '填写幂等字段',
    ready: hasIdempotencyFields.value,
    detail: hasIdempotencyFields.value ? '幂等字段已填写。' : '例如 code 或 sourceId,revision。',
  },
  {
    id: 'pipeline-id',
    label: '保存 Pipeline',
    ready: Boolean(savedPipelineId.value.trim()),
    detail: savedPipelineId.value.trim() || 'Payload 预览通过不等于 pipeline dry-run；请先保存 pipeline。',
  },
])
// The dry-run / save-only run buttons drive executePipeline(), which only needs a saved (or pasted)
// pipeline ID — the pipeline already holds target/mapping/idempotency server-side. So the run gate is
// decoupled from the full BUILD checklist (dryRunReadinessItems, kept as authoring guidance): an operator
// re-running an existing pipeline by pasting its ID must not be blocked by an unfilled builder. See #2232.
const canRunPipeline = computed(() => savedPipelineId.value.trim() !== '')
const externalWriteDryRunToken = computed(() => externalWriteDryRunResult.value?.dryRunToken || '')
const K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE = 'k3-test-only-exact-two-add-v1'
const externalWriteAcceptancePolicy = computed(() => {
  const evidence = isRecord(externalWriteDryRunResult.value?.evidence) ? externalWriteDryRunResult.value?.evidence : null
  const policy = evidence && isRecord(evidence.acceptancePolicy) ? evidence.acceptancePolicy : null
  return policy?.profile === K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE ? policy : null
})
const externalWriteCleanupRequired = computed(() => externalWriteAcceptancePolicy.value?.cleanupRequired === true)
const externalWriteAcceptanceReady = computed(() => externalWriteAcceptancePolicy.value?.ready === true)
const externalWriteAcceptanceSummary = computed(() => {
  const policy = externalWriteAcceptancePolicy.value
  if (!policy) return ''
  return policy.ready === true
    ? '测试快车道门禁通过：精确 2 行、全部 add、无 update/skip/held/failed；Apply 后必须由 K3 管理员完成原生清理。'
    : '测试快车道门禁未通过：必须精确 2 行且全部为 add；当前 token 不可用于 Apply。'
})
const externalWriteCanDryRun = computed(() => Boolean(
  savedPipelineId.value.trim()
  && runningExternalWrite.value === ''
  && runningPipeline.value === '',
))
const externalWriteCanApply = computed(() => Boolean(
  savedPipelineId.value.trim()
  && externalWriteDryRunResult.value?.canApply === true
  && externalWriteDryRunToken.value
  && externalWriteAcceptReview.value
  && (!externalWriteCleanupRequired.value || externalWriteAcceptCleanup.value)
  && auth.hasPermission('integration:write')
  && runningExternalWrite.value === ''
  && runningPipeline.value === '',
))
const externalWriteDryRunMetrics = computed(() => metricRowsFromCounts(externalWriteDryRunResult.value?.counts, [
  'sourceRows',
  'planned',
  'add',
  'update',
  'skip',
  'held',
  'failed',
]))
const externalWriteApplyMetrics = computed(() => metricRowsFromCounts(externalWriteApplyResult.value?.counts, [
  'add',
  'update',
  'skip',
  'held',
  'failed',
  'written',
]))
const externalWriteApplyRunId = computed(() => {
  const id = externalWriteApplyResult.value?.run?.id
  return typeof id === 'string' ? id : ''
})
const externalWriteReviewSummary = computed(() => {
  const result = externalWriteDryRunResult.value
  if (!result) return '先执行外部写 dry-run；apply 必须使用本次 dry-run token。'
  const status = typeof result.status === 'string' ? result.status : 'unknown'
  const counts = result.counts || {}
  const add = counts.add ?? counts.created ?? 0
  const update = counts.update ?? counts.updated ?? 0
  const failed = counts.failed ?? 0
  return `dry-run ${status} · add ${add} / update ${update} / failed ${failed} · ${result.canApply === true ? '可申请 apply' : 'Apply blocked'}`
})
const externalWriteEvidenceText = computed(() => {
  const result = externalWriteDryRunResult.value
  if (!result) return ''
  const evidence = isRecord(result.evidence) ? result.evidence : {}
  const sourceRead = isRecord(evidence.sourceRead) ? evidence.sourceRead : null
  return JSON.stringify({
    status: typeof result.status === 'string' ? result.status : 'unknown',
    canApply: result.canApply === true,
    dryRunTokenPresent: Boolean(result.dryRunToken),
    revisionPresent: Boolean(result.revision),
    rowErrorTypes: valuesFreeTokenList(evidence.rowErrorTypes),
    errorTypes: valuesFreeTokenList(evidence.errorTypes),
    acceptancePolicy: externalWriteAcceptancePolicy.value ? {
      profile: K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE,
      ready: externalWriteAcceptanceReady.value,
      expectedRows: 2,
      operationMode: 'add-only',
      cleanupRequired: externalWriteCleanupRequired.value,
    } : undefined,
    sourceRead: sourceRead ? {
      complete: sourceRead.complete === true,
      truncated: sourceRead.truncated === true,
      pagesRead: typeof sourceRead.pagesRead === 'number' ? sourceRead.pagesRead : undefined,
    } : undefined,
  }, null, 2)
})
const dryRunBlockedSummary = computed(() => {
  const missing = dryRunReadinessItems.value.filter((item) => !item.ready)
  if (missing.length === 0) return '已满足 dry-run 前置条件。Dry-run 只生成 preview，不写外部系统。'
  return `还缺 ${missing.length} 项：${missing.map((item) => item.label).join('、')}`
})
const configuredTableActions = computed(() => tableActions.value.filter((action) => action.configured === true))
const selectedTableAction = computed(() => tableActions.value.find((action) => action.actionId === selectedTableActionId.value) || configuredTableActions.value[0] || tableActions.value[0] || null)
type TableActionDisplayKey = keyof NonNullable<IntegrationTableActionMetadata['display']>
type TableActionDisplay = NonNullable<IntegrationTableActionMetadata['display']>

const GENERIC_TABLE_ACTION_KIND = 'apply_to_target_table'
const TABLE_ACTION_GENERIC_APPLY_LABEL = 'Apply 到目标表'
const DOMAIN_SPECIFIC_APPLY_LABEL_PATTERN = /备料表|stock[-\s]?preparation/i

function safeTableActionDisplay(action: IntegrationTableActionMetadata | null | undefined): TableActionDisplay | null {
  const display = action?.display
  return display?.genericActionKind === GENERIC_TABLE_ACTION_KIND ? display : null
}

function safeTableActionCommandLabel(value: string, fallback: string): string {
  return DOMAIN_SPECIFIC_APPLY_LABEL_PATTERN.test(value) ? fallback : value
}

function tableActionDisplayString(
  action: IntegrationTableActionMetadata | null | undefined,
  zhKey: TableActionDisplayKey,
  key: TableActionDisplayKey,
  fallback: string,
): string {
  const display = safeTableActionDisplay(action)
  const localized = display?.[zhKey]
  if (typeof localized === 'string' && localized.trim()) {
    const value = localized.trim()
    return key === 'commandLabel' ? safeTableActionCommandLabel(value, fallback) : value
  }
  const value = display?.[key]
  if (typeof value === 'string' && value.trim()) {
    const normalized = value.trim()
    return key === 'commandLabel' ? safeTableActionCommandLabel(normalized, fallback) : normalized
  }
  return fallback
}

function tableActionOptionLabel(action: IntegrationTableActionMetadata): string {
  const command = tableActionDisplayString(action, 'commandLabelZh', 'commandLabel', TABLE_ACTION_GENERIC_APPLY_LABEL)
  const preset = tableActionDisplayString(action, 'presetLabelZh', 'presetLabel', '')
  return preset ? `${command} · ${preset}` : command
}

const tableActionApplyCommandLabel = computed(() => tableActionDisplayString(
  selectedTableAction.value,
  'commandLabelZh',
  'commandLabel',
  TABLE_ACTION_GENERIC_APPLY_LABEL,
))
const tableActionDisplayContextItems = computed(() => {
  const action = selectedTableAction.value
  if (!action) return []
  return [
    ['预设', tableActionDisplayString(action, 'presetLabelZh', 'presetLabel', '')],
    ['目标', tableActionDisplayString(action, 'targetLabelZh', 'targetLabel', '')],
    ['策略', tableActionDisplayString(action, 'policyLabelZh', 'policyLabel', '')],
  ]
    .filter((entry): entry is [string, string] => Boolean(entry[1]))
    .map(([label, value]) => `${label}: ${value}`)
})
const tableActionCounts = computed(() => tableActionDryRunResult.value?.counts || {})
const tableActionManualConfirmCount = computed(() => Number(tableActionCounts.value.manual_confirm || 0))
const tableActionDryRunToken = computed(() => tableActionDryRunResult.value?.dryRunToken || '')
const tableActionLargeBomBounded = computed(() => isLargeBomBoundedTableActionResult(tableActionDryRunResult.value))
const tableActionBoundedPreview = computed(() => {
  const result = tableActionDryRunResult.value
  if (!result) return null
  if (isRecord(result.boundedPreview)) return result.boundedPreview
  const evidence = isRecord(result.evidence) ? result.evidence : null
  const expansion = evidence && isRecord(evidence.expansion) ? evidence.expansion : null
  return expansion && isRecord(expansion.boundedPreview) ? expansion.boundedPreview : null
})
const tableActionBoundedErrorTypes = computed(() => {
  const preview = tableActionBoundedPreview.value
  if (Array.isArray(preview?.errorTypes)) return preview.errorTypes.filter((entry): entry is string => typeof entry === 'string')
  const evidence = isRecord(tableActionDryRunResult.value?.evidence) ? tableActionDryRunResult.value?.evidence : null
  const expansion = evidence && isRecord(evidence.expansion) ? evidence.expansion : null
  return Array.isArray(expansion?.errorTypes) ? expansion.errorTypes.filter((entry): entry is string => typeof entry === 'string') : []
})
const tableActionBoundedPreviewMetrics = computed(() => {
  const preview = tableActionBoundedPreview.value
  if (!preview) return []
  return [
    { id: 'rows-expanded', label: 'rows', value: numberMetric(preview.rowsExpanded) },
    { id: 'read-count', label: 'reads', value: numberMetric(preview.readCount) },
    { id: 'max-rows', label: 'maxRows', value: numberMetric(preview.maxRows) },
    { id: 'max-pages', label: 'maxPages', value: numberMetric(preview.maxPages) },
    { id: 'max-read-count', label: 'maxReadCount', value: numberMetric(preview.maxReadCount) },
    { id: 'max-elapsed-ms', label: 'maxElapsedMs', value: numberMetric(preview.maxElapsedMs) },
  ].filter((metric) => metric.value !== '')
})
const tableActionPlanEvidence = computed(() => {
  const evidence = isRecord(tableActionDryRunResult.value?.evidence) ? tableActionDryRunResult.value?.evidence : null
  return evidence && isRecord(evidence.plan) ? evidence.plan : null
})
const tableActionDuplicateDiagnostics = computed(() => {
  const diagnostics = tableActionPlanEvidence.value && isRecord(tableActionPlanEvidence.value.duplicateExpandedKeyDiagnostics)
    ? tableActionPlanEvidence.value.duplicateExpandedKeyDiagnostics
    : null
  if (!diagnostics || diagnostics.conflictType !== 'duplicate_expanded_key') return null
  return diagnostics
})
const tableActionDuplicateMetrics = computed(() => {
  const diagnostics = tableActionDuplicateDiagnostics.value
  if (!diagnostics) return []
  const parentCounts = isRecord(diagnostics.parentShapeCounts) ? diagnostics.parentShapeCounts : {}
  const quantityCounts = isRecord(diagnostics.quantityShapeCounts) ? diagnostics.quantityShapeCounts : {}
  const stableCounts = isRecord(diagnostics.stableDiscriminatorCounts) ? diagnostics.stableDiscriminatorCounts : {}
  return [
    { id: 'groups', label: 'groups', value: numberMetric(diagnostics.groupCount) },
    { id: 'rows', label: 'rows', value: numberMetric(diagnostics.rowCount) },
    { id: 'same-parent', label: 'sameParent', value: numberMetric(parentCounts.same_parent) },
    { id: 'cross-parent', label: 'crossParent', value: numberMetric(parentCounts.cross_parent) },
    { id: 'quantity-varied', label: 'quantityVaried', value: numberMetric(quantityCounts.varied) },
    { id: 'stable', label: 'stableDiscriminator', value: numberMetric(stableCounts.any) },
  ].filter((metric) => metric.value !== '')
})
const tableActionDuplicatePolicies = computed(() => {
  const diagnostics = tableActionDuplicateDiagnostics.value
  return Array.isArray(diagnostics?.allowedPolicies)
    ? diagnostics.allowedPolicies.filter((policy): policy is string => typeof policy === 'string')
    : []
})
const tableActionConflictPolicyReview = computed(() => {
  const review = tableActionPlanEvidence.value && isRecord(tableActionPlanEvidence.value.conflictPolicyReview)
    ? tableActionPlanEvidence.value.conflictPolicyReview
    : null
  return review && review.conflictType === 'duplicate_expanded_key' ? review : null
})
const tableActionConflictPolicySelections = computed(() => {
  const review = tableActionConflictPolicyReview.value
  const rows = Array.isArray(review?.selectedPolicies) ? review.selectedPolicies.filter(isRecord) : []
  const out = new Map<string, { policy: string, scope: string }>()
  for (const row of rows) {
    if (typeof row.fingerprint !== 'string' || typeof row.policy !== 'string') continue
    out.set(row.fingerprint, {
      policy: row.policy,
      scope: typeof row.scope === 'string' ? row.scope : 'default',
    })
  }
  return out
})
const tableActionDuplicateResolution = computed(() => {
  const resolution = tableActionPlanEvidence.value && isRecord(tableActionPlanEvidence.value.duplicateExpandedKeyResolution)
    ? tableActionPlanEvidence.value.duplicateExpandedKeyResolution
    : null
  return resolution && resolution.conflictType === 'duplicate_expanded_key' ? resolution : null
})
const tableActionDuplicateResolutionSelections = computed(() => {
  const resolution = tableActionDuplicateResolution.value
  const out = new Map<string, { label: string }>()
  const resolvedRows = Array.isArray(resolution?.resolvedPolicies) ? resolution.resolvedPolicies.filter(isRecord) : []
  for (const row of resolvedRows) {
    if (typeof row.fingerprint !== 'string') continue
    const discriminator = typeof row.discriminator === 'string' ? row.discriminator : 'stable'
    out.set(row.fingerprint, { label: `resolved · ${discriminator}` })
  }
  const heldRows = Array.isArray(resolution?.heldPolicies) ? resolution.heldPolicies.filter(isRecord) : []
  for (const row of heldRows) {
    if (typeof row.fingerprint !== 'string' || out.has(row.fingerprint)) continue
    const reason = typeof row.reason === 'string' ? row.reason : 'held'
    out.set(row.fingerprint, { label: `held · ${reason}` })
  }
  return out
})
const tableActionResolvedDuplicateGroupCount = computed(() => Number(tableActionDuplicateResolution.value?.resolvedGroupCount || 0))
const tableActionHeldDuplicateGroupCount = computed(() => Number(tableActionDuplicateResolution.value?.heldGroupCount || 0))
const tableActionHeldReasonMetrics = computed(() => {
  const counts = tableActionDuplicateResolution.value?.heldReasonCounts
  if (!isRecord(counts)) return []
  return Object.entries(counts)
    .filter(([reason, count]) => safeEvidenceToken(reason) && typeof count === 'number' && Number.isFinite(count) && count > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([reason, count]) => ({ id: reason, label: reason, value: String(count) }))
})
const tableActionStoredConflictPolicyCount = computed(() => Number(tableActionTableScopePolicies.value?.policyCount || 0))
const tableActionDuplicateGroups = computed<DuplicateExpandedGroupView[]>(() => {
  const diagnostics = tableActionDuplicateDiagnostics.value
  const groups = Array.isArray(diagnostics?.groups) ? diagnostics.groups.filter(isRecord) : []
  return groups.slice(0, 8).map((group, index) => {
    const stable = isRecord(group.stableDiscriminators) ? group.stableDiscriminators : {}
    const stableLabels = [
      stable.sourceDetail === true ? 'sourceDetail' : '',
      stable.pathParent === true ? 'pathParent' : '',
      stable.sortLine === true ? 'sortLine' : '',
    ].filter(Boolean)
    return {
      ordinal: numberMetric(group.ordinal) || String(index + 1),
      fingerprint: typeof group.fingerprint === 'string' ? group.fingerprint : `group-${index + 1}`,
      rowCount: numberMetric(group.rowCount) || '0',
      parentShape: typeof group.parentShape === 'string' ? group.parentShape : 'unknown',
      quantityShape: typeof group.quantityShape === 'string' ? group.quantityShape : 'unknown',
      attributeShape: typeof group.attributeShape === 'string' ? group.attributeShape : 'unknown',
      stableDiscriminator: stableLabels.length ? stableLabels.join('+') : 'none',
      currentPolicy: tableActionConflictPolicySelections.value.get(typeof group.fingerprint === 'string' ? group.fingerprint : '')?.policy || 'hold',
      currentScope: tableActionConflictPolicySelections.value.get(typeof group.fingerprint === 'string' ? group.fingerprint : '')?.scope || 'default',
      draftPolicy: tableActionDuplicatePolicyDrafts.value[typeof group.fingerprint === 'string' ? group.fingerprint : ''] || tableActionConflictPolicySelections.value.get(typeof group.fingerprint === 'string' ? group.fingerprint : '')?.policy || 'hold',
      resolutionLabel: tableActionDuplicateResolutionSelections.value.get(typeof group.fingerprint === 'string' ? group.fingerprint : '')?.label || 'held · default_hold',
    }
  })
})
const tableActionEvidenceText = computed(() => {
  const evidence = tableActionApplyResult.value?.evidence || tableActionDryRunResult.value?.evidence
  return evidence ? JSON.stringify(evidence, null, 2) : ''
})
const stockPreparationTargetEvidence = computed(() => {
  const evidence = stockPreparationTargetResult.value?.evidence
  return isRecord(evidence) ? evidence : null
})
const stockPreparationTargetSummary = computed(() => {
  const result = stockPreparationTargetResult.value
  if (!result) return '尚未检查标准备料表 readiness。'
  const status = result.ready ? 'ready' : 'not_ready'
  const mode = result.mode || String(stockPreparationTargetEvidence.value?.mode || 'unknown')
  return `target ${status} · ${mode}`
})
const stockPreparationTargetMetrics = computed(() => {
  const evidence = stockPreparationTargetEvidence.value
  if (!evidence) return []
  const metrics: Array<{ id: string, label: string, value: string }> = []
  const fieldCounts = isRecord(evidence.fieldCounts) ? evidence.fieldCounts : null
  const missingFields = Array.isArray(evidence.missingFields) ? evidence.missingFields : []
  if (fieldCounts && typeof fieldCounts.total === 'number') metrics.push({ id: 'fields', label: 'fields', value: String(fieldCounts.total) })
  if (fieldCounts && typeof fieldCounts.plmSystem === 'number') metrics.push({ id: 'system', label: 'system', value: String(fieldCounts.plmSystem) })
  if (fieldCounts && typeof fieldCounts.humanPreserved === 'number') metrics.push({ id: 'human', label: 'human', value: String(fieldCounts.humanPreserved) })
  metrics.push({ id: 'missing', label: 'missing', value: String(missingFields.length) })
  const optionSources = Array.isArray(evidence.optionSources) ? evidence.optionSources : []
  metrics.push({ id: 'optionSources', label: 'optionSources', value: String(optionSources.length) })
  return metrics
})
const stockPreparationTargetEvidenceText = computed(() => {
  const evidence = stockPreparationTargetEvidence.value
  return evidence ? JSON.stringify(evidence, null, 2) : ''
})
// FOS-3: the field-option-sync presets resolve a FOS-1 preset on the generic
// /api/integration/field-options/sync route. Only the stock-preparation preset is
// wired today (additional presets are gated to FOS-4); hardcoding the single option
// keeps FOS-3 minimal while the picker UI is the generalization seam.
const fieldOptionSyncPresets = [
  { presetId: 'preset.stock-preparation.v1', label: '备料选项同步 / Stock Preparation' },
] as const
const fieldOptionSyncPresetId = ref<string>(fieldOptionSyncPresets[0].presetId)
// FOS-3: which route the last submit took. Surfaced as a DOM note so the dual-route
// dispatch is never silent — actionBindings keep the stock-prep compatibility path.
const fieldOptionSyncPathNote = ref('')
const stockPreparationOptionSyncPlaceholder = JSON.stringify({
  optionSets: {
    material_type: [
      { value: 'plate', label: 'Plate' },
    ],
    blank_type: [
      { value: 'casting', label: 'Casting' },
    ],
    stock_preparation_status: [
      {
        value: 'pending',
        label: 'Pending',
        actionBindings: [{ actionId: 'plm.stock-preparation.pull-bom.v1' }],
      },
    ],
  },
}, null, 2)
const stockPreparationOptionSyncEvidenceText = computed(() => {
  const evidence = stockPreparationOptionSyncResult.value?.evidence
  return evidence ? JSON.stringify(evidence, null, 2) : ''
})
const stockPreparationOptionSyncCanRun = computed(() => Boolean(
  auth.hasPermission('integration:admin')
  && stockPreparationOptionSyncText.value.trim()
  && syncingStockPreparationOptions.value === false,
))
const tableActionCanDryRun = computed(() => Boolean(
  selectedTableAction.value?.configured
  && tableActionProjectNo.value.trim()
  && runningTableAction.value === '',
))
const tableActionCanApply = computed(() => Boolean(
  selectedTableAction.value?.configured
  && tableActionProjectNo.value.trim()
  && tableActionDryRunResult.value?.canApply === true
  && tableActionDryRunToken.value
  && auth.hasPermission('integration:write')
  && runningTableAction.value === ''
  && tableActionConflictPolicyDirty.value === false
  && Object.keys(tableActionDuplicateRunPolicies.value).length === 0
  && (tableActionManualConfirmCount.value === 0 || tableActionAcceptManualConfirmHold.value)
  && (tableActionResolvedDuplicateGroupCount.value === 0 || tableActionAcceptDuplicateResolution.value)
))
const tableActionReviewSummary = computed(() => {
  if (!selectedTableAction.value) return '当前部署没有可用表动作。'
  if (!selectedTableAction.value.configured) return '该动作尚未由管理员配置源/目标绑定，不能运行。'
  if (!tableActionDryRunResult.value) return '输入项目号后先 dry-run；apply 必须使用本次 dry-run token，并由服务端重新计算计划。'
  const status = tableActionDryRunResult.value.status || 'unknown'
  const counts = tableActionCounts.value
  if (tableActionLargeBomBounded.value) {
    const rows = numberMetric(tableActionBoundedPreview.value?.rowsExpanded) || '0'
    const reads = numberMetric(tableActionBoundedPreview.value?.readCount) || '0'
    return `dry-run ${status} · bounded rows ${rows} / reads ${reads} · Apply blocked`
  }
  return `dry-run ${status} · add ${counts.add || 0} / update ${counts.update || 0} / skip ${counts.skip || 0} / inactive ${counts.inactive || 0} / manual ${counts.manual_confirm || 0}`
})

function setStatus(message: string, kind: 'success' | 'error' | 'idle' = 'idle'): void {
  statusMessage.value = message
  statusKind.value = kind
}

type WorkbenchConnectionErrorContext = 'bridge-data-sources' | 'bridge-schema' | 'test' | 'objects' | 'schema'

function rawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error || '')
}

function friendlyConnectionErrorMessage(message: string): string {
  const text = message || ''
  if (/Data source with id ['"][^'"]+['"] not found|ExternalSystemNotFound|DATA_SOURCE_NOT_FOUND|external system .*not found/i.test(text)) {
    return '引用的连接或数据源不存在、已删除，或不属于当前账号/工作区；请在上方「外接数据源」面板里确认后重新选择连接并保存。'
  }
  if (/^(?:401|403)(?:\s|$)|DATA_SOURCE_PRINCIPAL_REQUIRED|owner principal|principal required|missing principal|unauthori[sz]ed|forbidden|access denied|permission|无权|权限/i.test(text)) {
    return '当前账号无权读取该连接或 schema；请确认登录账号、tenant/workspace、以及上方「外接数据源」面板的权限。'
  }
  if (/object required|missing object|object not found|table not found|unknown object|unknown table|relation .*does not exist|找不到.*(?:对象|表|视图)/i.test(text)) {
    return '找不到当前对象/表/视图；请重新加载对象列表并选择仍存在的对象。'
  }
  if (/not found|不存在|已删除/i.test(text)) {
    return '引用的连接或数据源不存在、已删除，或不属于当前账号/工作区；请在上方「外接数据源」面板里确认后重新选择连接并保存。'
  }
  if (/schema blocked|schema unavailable|empty schema|no columns|columns?|schema|列信息/i.test(text)) {
    return '无法读取 schema/列信息；请检查数据源权限、schema 可见性或数据库驱动返回。'
  }
  if (/unsupported|writable|not readable|source kind|adapter|不支持|不可读/i.test(text)) {
    return '当前连接不是可读 source 或不支持 SQL 只读通道；请选择 data-source:sql-readonly source。'
  }
  // SQL/data-source bridge errors can contain driver messages, object names, or connection hints.
  // Keep the bridge fallback values-free; non-bridge systems still use the legacy raw path.
  return '连接请求失败；请重试，或让管理员查看服务端日志中的对应错误。'
}

function sqlServerConnectionErrorSummary(message: string): string {
  const text = message || ''
  if (/SQLSERVER_EXECUTOR_MISSING|queryExecutor|executor|injected|注入|执行器/i.test(text)) {
    return 'SQLSERVER_EXECUTOR_MISSING · SQL 执行器未配置'
  }
  if (/SQLSERVER_TEST_FAILED|TLS\/SSL unsupported protocol|unsupported protocol/i.test(text)) {
    return 'SQLSERVER_TEST_FAILED · TLS/SSL/protocol compatibility'
  }
  return 'SQL 只读来源当前处于异常状态；请查看服务端日志中的对应错误。'
}

function workbenchConnectionErrorPrefix(context: WorkbenchConnectionErrorContext, side?: WorkbenchSide): string {
  const label = side === 'target' ? '目标' : '来源'
  if (context === 'bridge-data-sources') return '加载「外接数据源」连接失败'
  if (context === 'bridge-schema') return '加载 SQL 表/视图失败'
  if (context === 'test') return `${label}连接测试失败`
  if (context === 'schema') return `加载${label} schema 失败`
  return `加载${label}对象失败`
}

function formatWorkbenchConnectionError(error: unknown, context: WorkbenchConnectionErrorContext, side?: WorkbenchSide): string {
  const text = integrationApiErrorCode(error) === 'CONNECTION_TEST_OWNER_ONLY'
    ? '只有连接的所有者能测试这个连接。'
    : friendlyConnectionErrorMessage(rawErrorMessage(error))
  return `${workbenchConnectionErrorPrefix(context, side)}：${text}`
}

function selectedSystemForSide(side: WorkbenchSide): WorkbenchExternalSystem | null {
  return side === 'source' ? selectedSourceSystem.value : selectedTargetSystem.value
}

function formatSideConnectionError(error: unknown, context: Extract<WorkbenchConnectionErrorContext, 'test' | 'objects' | 'schema'>, side: WorkbenchSide, systemKind?: string): string {
  if (systemKind === DATA_SOURCE_BRIDGE_KIND) {
    return formatWorkbenchConnectionError(error, context, side)
  }
  return rawErrorMessage(error)
}

function currentScope() {
  return {
    tenantId: scope.tenantId.trim() || 'default',
    workspaceId: scope.workspaceId || null,
  }
}

function isAdvancedSystem(system: WorkbenchExternalSystem): boolean {
  return adapterMetadataByKind.value.get(system.kind)?.advanced === true
}

function adapterSupportsSide(kind: string, side: WorkbenchSide): boolean {
  const metadata = adapterMetadataByKind.value.get(kind)
  if (!metadata) return true
  const roles = new Set(metadata.roles)
  if (!roles.has(side) && !roles.has('bidirectional')) return false
  const supports = new Set(metadata.supports || [])
  if (side === 'source') {
    return supports.size === 0 || supports.has('read') || supports.has('listObjects') || supports.has('getSchema')
  }
  return supports.size === 0 || supports.has('upsert') || supports.has('write') || supports.has('create') || supports.has('update')
}

function canUseSystemForSide(system: WorkbenchExternalSystem, side: WorkbenchSide): boolean {
  if (side === 'source') return canReadFromSystem(system) && adapterSupportsSide(system.kind, 'source')
  return canWriteToSystem(system) && adapterSupportsSide(system.kind, 'target')
}

function runtimeBlockerForSystem(system: WorkbenchExternalSystem | null): string {
  if (!system) return ''
  const errorText = system.lastError || ''
  if (system.kind === K3_WISE_SQLSERVER_KIND && /SQLSERVER_EXECUTOR_MISSING|queryExecutor|executor|injected|注入|执行器/i.test(errorText)) {
    return 'SQL 连接已配置，但当前部署未注入 SQL 执行器（SQLSERVER_EXECUTOR_MISSING）；可保留为高级连接，暂不能作为可读 source 执行 dry-run。'
  }
  if (system.kind === K3_WISE_SQLSERVER_KIND && /SQLSERVER_TEST_FAILED|TLS\/SSL unsupported protocol|unsupported protocol/i.test(errorText)) {
    return 'PLM SQL source 连接测试失败（SQLSERVER_TEST_FAILED）；对象列表或表内历史数据只能证明配置/数据存在，不能证明 live source 已连接。'
  }
  if (system.kind === K3_WISE_SQLSERVER_KIND && system.status === 'error' && !errorText) {
    return 'K3 SQL Server 只读通道需要部署 allowlist queryExecutor 后才能读取样本或作为 source。'
  }
  if (system.kind === K3_WISE_SQLSERVER_KIND && system.status === 'error') {
    return 'SQL 只读来源当前处于异常状态；请先通过连接测试和样本预览，再作为 source 执行 dry-run。'
  }
  return ''
}

function isK3WiseSystem(system: WorkbenchExternalSystem): boolean {
  return system.kind.startsWith('erp:k3-wise')
}

function showConnectionGuide(): void {
  inventoryExpanded.value = true
  if (refuseWhileSavingDraft()) return
  // An id means the form edits a saved connection, and the next save would overwrite it.
  // Without an id it is a draft that exists nowhere else, so it stays.
  const hadSavedConnection = Boolean(connectionDraft.id)
  if (hadSavedConnection) resetConnectionDraft()
  const opened = hadSavedConnection
    ? '已打开空白表单。之前保存的连接不受影响；如果刚才改过但没保存，那些修改没有保留。'
    : '已打开连接草稿区，还没保存的内容会保留；要重新填写，请点「清空草稿」。'
  setStatus(`${opened}连接 K3 WISE 请优先使用预设；SQL 数据库和 HTTP 接口也可以到「数据工厂」点「新增连接」，按向导填写。`, 'idle')
}

function showSqlSetup(): void {
  showAdvancedConnectors.value = true
  inventoryExpanded.value = true
  setStatus('已显示 SQL / 高级连接。SQL source 需要部署 allowlist queryExecutor 后才能读取。', 'idle')
}

function isSourceOptionDisabled(system: WorkbenchExternalSystem): boolean {
  return runtimeBlockerForSystem(system) !== ''
}

function focusStagingInstall(): void {
  if (typeof document === 'undefined') return
  const input = document.querySelector('[data-testid="staging-project-id"]')
  if (input && 'focus' in (input as HTMLElement)) {
    try { (input as HTMLElement).focus() } catch { /* jsdom may not support focus */ }
  }
  const installButton = document.querySelector('[data-testid="install-staging"]')
  if (installButton && 'scrollIntoView' in (installButton as HTMLElement)) {
    try { (installButton as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'center' }) } catch { /* jsdom: no-op */ }
  }
}

function showStagingSetup(): void {
  inventoryExpanded.value = true
  setStatus('创建 staging 多维表后即可在 staging 卡片上「作为 Dry-run 来源」。Project ID 留空时后端会自动使用插件专用作用域。', 'idle')
  focusStagingInstall()
}

function stringifyConnectionDraftJson(value: unknown): string {
  return JSON.stringify(value && typeof value === 'object' ? value : {}, null, 2)
}

/** The answer of a running save puts the saved id into the form: other settings put there meanwhile would replace that connection. */
function refuseWhileSavingDraft(): boolean {
  if (!savingConnectionDraft.value) return false
  setStatus('正在保存表单里的连接，保存完成后请再点一次。', 'idle')
  return true
}

function clearConnectionDraft(): void {
  if (!refuseWhileSavingDraft()) resetConnectionDraft()
}

function resetConnectionDraft(): void {
  connectionDraft.id = ''
  connectionDraft.name = ''
  connectionDraft.kind = adapters.value.find((adapter) => !adapter.advanced)?.kind || ''
  connectionDraft.role = 'source'
  connectionDraft.status = 'active'
  connectionDraftLoadedStatus.value = null
  connectionDraft.configText = '{}'
  connectionDraft.capabilitiesText = '{}'
  connectionDraft.connectionId = ''
  connectionDraft.dataSourceObject = ''
  clearBridgeDataSourceObjects()
  connectionDraftMode.value = 'new'
}

// 列表加宽（非 null workspace hint 回退到同租户 null 行）与 upsert/delete 不加宽之间的那道不对称，落在这
// 块屏幕上：回退来的行读得到，编辑/停用/启用/删除却够不着（带 id 的 upsert 被服务端以 409
// EXTERNAL_SYSTEM_SCOPE_MISMATCH 拒掉，删除 404）。这里是屏幕侧的判据，`IntegrationConnectionSection`
// 据此把这四个按钮置灰；下面每个写动作里再挡一次，是因为置灰只是外观——回调本身被别处调用（例如
// openConnectionFromOverview 走 editConnection）时，按钮的 disabled 拦不住它。这两道都是 UX；唯一算数的边界
// 在服务端（上述 409 / 404），不经浏览器直调路由也一样被拒。
// 复制不挡：复制清空 id，本来就是在当前作用域新建一条。
// **测试连接不在此列**，而且不许进这个名单：服务端的 persistExternalSystemTestResult（#5534）按行自己的
// 作用域落库，对回退来的行是真的写得进去的（见 externalSystemScopeTestWriteNote）。所以那条路径保持可用，
// 只在测完之后如实说明写到了哪一行——拿「只读」这种说法盖过去，才会让置灰的量和实际写不动的量对不上。
function connectionScopeWriteBlock(system: WorkbenchExternalSystem): string {
  return externalSystemScopeWriteBlock(system, currentScope(), locale.value)
}

function refuseScopeBlockedConnectionWrite(system: WorkbenchExternalSystem, action: string): boolean {
  const blocked = connectionScopeWriteBlock(system)
  if (!blocked) return false
  setStatus(`无法${action}「${system.name}」：${blocked}`, 'error')
  return true
}

// 同一道作用域不对称的第五、第六个入口 —— 清洗表卡片上的「作为 Dry-run 来源」/「作为目标多维表」。
// 它们不在上面那份「四动作」名单里,但走的是同一条服务端路径:请求体带的是**按项目算出的确定性 id**
// (`stagingSourceSystemId(projectId)` / `multitableTargetSystemId(projectId)`),不是新建用的随机 id。
// 所以当这个项目的 staging / 目标连接早先建在租户级(workspace_id IS NULL)、而当前工作区框非空时,
// findExisting 在精确作用域内落空,服务端 assertHintedIdDoesNotTargetTenantWideRow 直接拒:
// 409 EXTERNAL_SYSTEM_SCOPE_MISMATCH(插件侧 L-10;加这道拒绝之前是撞 057 主键的 23505 → 无类型 500,
// 两种都是失败,所以这里只是把失败说清楚,不是回归)。
// 为什么在屏幕侧先拦一次:省掉一次注定失败的往返。
// (历史:`parseIntegrationResponse` 曾只保留 error.message、丢掉 error.code,那时这两处的 catch 直出
// message,操作员看到的就是一句英文 "external system belongs to the tenant-wide scope";现在 code 已透传,
// 见下面 `connectionWriteErrorText` —— 那是兜底,这道预检仍在,两者说的是同一句话。)
// 判据和文案都复用四动作那一套(`externalSystemScopeWriteBlock`),不另起第二套口径。
// 这里只会「少发一个注定失败的请求」,绝不改写入作用域去够那行租户级的连接 —— 那才是放宽。
// 列表里没有这一行时(没加载 / 分页外)不猜:照发,由服务端那道 409 兜底。
// 上面那道屏幕侧预检的**兜底**：列表里没有这一行时（没加载 / 分页外 / 刚被别处建到租户级），预检按约定
// 不猜、照发，请求就真的撞上服务端那道 409。此前 `parseIntegrationResponse` 只留 message、丢掉 code，
// 于是这里的 catch 只能直出英文原文 "external system belongs to the tenant-wide scope"；现在服务端的
// `error.code` 透传到 Error 上（workbench.ts），判据从「匹配英文散文」换成「匹配稳定的 wire code」。
//
// 为什么文案还是走 `externalSystemScopeWriteBlock`：不另起第二套口径 —— 预检拦下与服务端拒回，
// 操作员看到的必须是同一句话（含「测试连接不受此限」那半句）。
// 形状只有一种：服务端 assertHintedIdDoesNotTargetTenantWideRow 仅在「请求带非 null workspace hint
// 且该 id 的行是租户级(workspace_id IS NULL)」时抛这个码（lib/external-systems.cjs:588-606），
// 所以这里用 `{ workspaceId: null }` 对当前 hint 求那句话。hint 为空时该函数返回空串 —— 那说明这个码
// 出现在它本不该出现的形状里，此时**不编话**，退回服务端原 message。
const EXTERNAL_SYSTEM_SCOPE_MISMATCH_CODE = 'EXTERNAL_SYSTEM_SCOPE_MISMATCH'

function scopeMismatchWriteBlockFromError(error: unknown): string {
  if (integrationApiErrorCode(error) !== EXTERNAL_SYSTEM_SCOPE_MISMATCH_CODE) return ''
  return externalSystemScopeWriteBlock({ workspaceId: null }, currentScope(), locale.value)
}

// 写动作 catch 的统一出口：认得的 code 给中文人话，其它一律照旧直出 message（不改既有行为）。
function connectionWriteErrorText(error: unknown, action: string): string {
  const blocked = scopeMismatchWriteBlockFromError(error)
  if (blocked) return `无法${action}：${blocked}`
  if (integrationApiErrorCode(error) === 'EXTERNAL_SYSTEM_CREDENTIAL_REBIND_REQUIRED') {
    return `无法${action}：地址换到了另一个站点，原来的认证信息不会跟过去。这个表单不能填写认证信息，请改回原来的地址，或为新地址新建一条连接。`
  }
  if (integrationApiErrorCode(error) === CONNECTOR_NAME_CONFLICT_CODE) return `无法${action}：${CONNECTOR_NAME_CONFLICT_COPY.zh}`
  return error instanceof Error ? error.message : String(error)
}

function refuseScopeBlockedEnsureWrite(systemId: string, action: string): boolean {
  const existing = systems.value.find((system) => system.id === systemId)
  if (!existing) return false
  const blocked = connectionScopeWriteBlock(existing)
  if (!blocked) return false
  setStatus(`无法${action}：这个按钮按项目算出的固定 id「${systemId}」写这条连接。${blocked}`, 'error')
  return true
}

function editConnection(system: WorkbenchExternalSystem): void {
  if (refuseWhileSavingDraft() || refuseScopeBlockedConnectionWrite(system, '编辑')) return
  connectionDraft.id = system.id
  connectionDraft.name = system.name
  connectionDraft.kind = system.kind
  connectionDraft.role = system.role
  connectionDraft.status = system.status
  connectionDraftLoadedStatus.value = system.status
  connectionDraft.configText = stringifyConnectionDraftJson(system.config)
  connectionDraft.capabilitiesText = stringifyConnectionDraftJson(system.capabilities)
  connectionDraft.connectionId = (system.connectionId || bridgeConfigString(system.config, 'dataSourceId')).trim()
  connectionDraft.dataSourceObject = bridgeConfigString(system.config, 'object')
  if (system.kind === DATA_SOURCE_BRIDGE_KIND) void loadBridgeDataSourceObjects(connectionDraft.connectionId)
  connectionDraftMode.value = 'edit'
  inventoryExpanded.value = true
  setStatus(`已载入连接草稿：${system.name}`, 'idle')
}

function copyConnection(system: WorkbenchExternalSystem): void {
  if (refuseWhileSavingDraft()) return
  connectionDraft.id = ''
  connectionDraft.name = `${system.name} copy`
  connectionDraft.kind = system.kind
  connectionDraft.role = system.role
  connectionDraft.status = 'inactive'
  connectionDraftLoadedStatus.value = null
  connectionDraft.configText = stringifyConnectionDraftJson(system.config)
  connectionDraft.capabilitiesText = stringifyConnectionDraftJson(system.capabilities)
  connectionDraft.connectionId = (system.connectionId || bridgeConfigString(system.config, 'dataSourceId')).trim()
  connectionDraft.dataSourceObject = bridgeConfigString(system.config, 'object')
  if (system.kind === DATA_SOURCE_BRIDGE_KIND) void loadBridgeDataSourceObjects(connectionDraft.connectionId)
  connectionDraftMode.value = 'copy'
  inventoryExpanded.value = true
  setStatus(`已复制 ${system.name} 为新连接草稿；保存前请改名并确认用途。`, 'idle')
}

async function deactivateConnection(system: WorkbenchExternalSystem): Promise<void> {
  if (refuseScopeBlockedConnectionWrite(system, '停用')) return
  try {
    const updated = await upsertWorkbenchExternalSystem({
      ...currentScope(),
      id: system.id,
      name: system.name,
      kind: system.kind,
      role: system.role,
      status: 'inactive',
    })
    replaceSystem(updated)
    normalizeSystemSelections()
    setStatus(`连接已停用：${system.name}`, 'success')
  } catch (error) {
    setStatus(connectionWriteErrorText(error, '停用'), 'error')
  }
}

async function activateConnection(system: WorkbenchExternalSystem): Promise<void> {
  if (refuseScopeBlockedConnectionWrite(system, '启用')) return
  try {
    const updated = await upsertWorkbenchExternalSystem({
      ...currentScope(),
      id: system.id,
      name: system.name,
      kind: system.kind,
      role: system.role,
      status: 'active',
    })
    replaceSystem(updated)
    normalizeSystemSelections()
    setStatus(`连接已启用：${system.name}`, 'success')
  } catch (error) {
    setStatus(connectionWriteErrorText(error, '启用'), 'error')
  }
}

function confirmConnectionDelete(system: WorkbenchExternalSystem): boolean {
  if (typeof window === 'undefined' || typeof window.confirm !== 'function') return true
  return window.confirm(`删除连接「${system.name}」？只有未被 pipeline 引用的连接会被后端删除。`)
}

function clearDeletedSystemState(systemId: string): void {
  systems.value = systems.value.filter((system) => system.id !== systemId)
  if (sourceSystemId.value === systemId) sourceSystemId.value = ''
  if (targetSystemId.value === systemId) targetSystemId.value = ''
  if (connectionDraft.id === systemId) resetConnectionDraft()
  normalizeSystemSelections()
}

async function deleteConnection(system: WorkbenchExternalSystem): Promise<void> {
  if (refuseScopeBlockedConnectionWrite(system, '删除')) return
  if (!confirmConnectionDelete(system)) return
  deletingConnectionId.value = system.id
  try {
    await deleteWorkbenchExternalSystem(system.id, currentScope())
    clearDeletedSystemState(system.id)
    setStatus(`连接已删除：${system.name}`, 'success')
  } catch (error) {
    setStatus(connectionWriteErrorText(error, '删除'), 'error')
  } finally {
    deletingConnectionId.value = ''
  }
}

function parseConnectionDraftJson(text: string, label: string): Record<string, unknown> {
  const trimmed = text.trim()
  if (!trimmed) return {}
  const parsed = JSON.parse(trimmed) as unknown
  if (!isRecord(parsed)) throw new Error(`${label} 必须是 JSON object`)
  return parsed
}

const CONNECTION_DRAFT_SECRET_KEY_PATTERN = /(^|[._-])(password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|api[_-]?key|secret|signature|sign|auth|authorization)([._-]|$)/i
const CONNECTION_DRAFT_SECRET_TEXT_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|[?&](?:access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|api[_-]?key|secret|signature|sign|auth|password)=[^&#\s]+/i

function hasUnsafeConnectionDraftSecret(value: unknown, keyPath = ''): boolean {
  if (value === null || value === undefined) return false
  if (typeof value === 'string') {
    if (value === '<redacted>' || value === '%3Credacted%3E') return false
    if (CONNECTION_DRAFT_SECRET_KEY_PATTERN.test(keyPath) && value.trim()) return true
    return CONNECTION_DRAFT_SECRET_TEXT_PATTERN.test(value)
  }
  if (Array.isArray(value)) {
    return value.some((item, index) => hasUnsafeConnectionDraftSecret(item, `${keyPath}.${index}`))
  }
  if (isRecord(value)) {
    return Object.entries(value).some(([key, child]) => hasUnsafeConnectionDraftSecret(child, keyPath ? `${keyPath}.${key}` : key))
  }
  return false
}

async function saveConnectionDraft(): Promise<void> {
  const error = connectionDraftJsonError.value
  if (error) {
    setStatus(error, 'error')
    return
  }
  if (!canSaveConnectionDraft.value) {
    setStatus('连接草稿还缺名称、adapter 或合法角色。', 'error')
    return
  }
  savingConnectionDraft.value = true
  try {
    const system = await upsertWorkbenchExternalSystem({
      ...currentScope(),
      // Without `createOnly` the server would change the saved connection that has the same name.
      ...(connectionDraft.id ? { id: connectionDraft.id } : { createOnly: true }),
      name: connectionDraft.name.trim(),
      kind: connectionDraft.kind,
      role: connectionDraft.role,
      ...(connectionDraft.status !== connectionDraftLoadedStatus.value ? { status: connectionDraft.status } : {}),
      ...(isDataSourceBridgeKind.value ? { connectionId: connectionDraft.connectionId.trim() } : {}),
      config: isDataSourceBridgeKind.value
        ? buildDataSourceBridgeConfig()
        : parseConnectionDraftJson(connectionDraft.configText, 'config JSON'),
      capabilities: parseConnectionDraftJson(connectionDraft.capabilitiesText, 'capabilities JSON'),
    })
    replaceSystem(system)
    connectionDraft.id = system.id
    connectionDraft.name = system.name
    connectionDraft.kind = system.kind
    connectionDraft.role = system.role
    connectionDraft.status = system.status
    connectionDraftLoadedStatus.value = system.status
    connectionDraftMode.value = 'edit'
    normalizeSystemSelections()
    setStatus(`连接已保存：${system.name}`, 'success')
  } catch (error) {
    setStatus(connectionWriteErrorText(error, '保存连接'), 'error')
  } finally {
    savingConnectionDraft.value = false
  }
}

function selectedObjectLabel(side: WorkbenchSide): string {
  const objectName = side === 'source' ? sourceObjectName.value : targetObjectName.value
  const objects = side === 'source' ? sourceObjects.value : targetObjects.value
  const object = objects.find((item) => item.name === objectName)
  return object?.label || objectName
}

function getStagingAreaLabel(id: string): string {
  return stagingDatasetCopy[id]?.area || '数据集'
}

function stagingSourceSystemId(projectId: string): string {
  const suffix = (projectId || 'default').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'default'
  return `metasheet_staging_${suffix}`
}

function multitableTargetSystemId(projectId: string): string {
  const suffix = (projectId || 'default').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'default'
  return `metasheet_target_${suffix}`
}

function defaultStagingProjectId(): string {
  return `${currentScope().tenantId}:integration-core`
}

function effectiveStagingProjectId(): string {
  return stagingProjectId.value.trim() || defaultStagingProjectId()
}

const stagingProjectIdScopeWarning = computed(() => {
  const value = stagingProjectId.value.trim()
  if (!value || isIntegrationScopedProjectId(value)) return ''
  return `Project ID「${value}」不是 integration 作用域，安装会触发 plugin-scope 警告。留空可自动作用域，或一键规范化为以 :integration-core 结尾。`
})

const stagingProjectIdScopeStatus = computed(() => {
  const value = stagingProjectId.value.trim()
  if (!value) return `当前将使用 ${defaultStagingProjectId()}`
  if (isIntegrationScopedProjectId(value)) return `当前将使用 ${value}`
  return `当前为非 integration 作用域：${value}`
})

function onStagingProjectIdInput(event: Event): void {
  const target = event.target as HTMLInputElement | null
  stagingProjectId.value = target?.value ?? ''
}

function normalizeStagingProjectIdToScope(): void {
  const normalized = normalizeIntegrationProjectId(stagingProjectId.value, currentScope().tenantId)
  stagingProjectId.value = normalized
  setStatus(`Project ID 已规范化为 ${normalized}`, 'idle')
}

function descriptorToSchemaFields(descriptor: IntegrationStagingDescriptor | null): IntegrationObjectSchemaField[] {
  if (!descriptor) return []
  if (Array.isArray(descriptor.fieldDetails) && descriptor.fieldDetails.length > 0) {
    return descriptor.fieldDetails.map((field) => ({
      name: field.id,
      label: field.name,
      type: field.type,
      ...(Array.isArray(field.options) ? { options: field.options } : {}),
    }))
  }
  return descriptor.fields.map((field) => ({
    name: field,
    label: field,
    type: 'string',
  }))
}

function defaultMultitableTargetKeyFields(descriptor: IntegrationStagingDescriptor): string[] {
  const fieldNames = new Set(descriptorToSchemaFields(descriptor).map((field) => field.name))
  if (fieldNames.has('code')) return ['code']
  if (fieldNames.has('parentCode') && fieldNames.has('childCode')) {
    return ['parentCode', 'childCode', ...(fieldNames.has('sequence') ? ['sequence'] : [])]
  }
  if (fieldNames.has('externalId')) return ['externalId']
  if (fieldNames.has('id')) return ['id']
  return []
}

function buildStagingSourceObjectsConfig(): Record<string, StagingObjectConfig> {
  const objects: Record<string, StagingObjectConfig> = {}
  for (const descriptor of stagingDescriptors.value) {
    const target = stagingOpenTargetById.value.get(descriptor.id)
    if (!target?.sheetId) continue
    objects[descriptor.id] = {
      name: stagingDatasetCopy[descriptor.id]?.name || descriptor.name,
      sheetId: target.sheetId,
      viewId: target.viewId,
      baseId: target.baseId || stagingBaseId.value.trim() || null,
      openLink: target.openLink,
      fields: descriptor.fields,
      fieldDetails: descriptor.fieldDetails,
    }
  }
  return objects
}

function buildMultitableTargetObjectsConfig(): Record<string, StagingObjectConfig> {
  const objects: Record<string, StagingObjectConfig> = {}
  for (const descriptor of stagingDescriptors.value) {
    const target = stagingOpenTargetById.value.get(descriptor.id)
    if (!target?.sheetId) continue
    const keyFields = defaultMultitableTargetKeyFields(descriptor)
    objects[descriptor.id] = {
      name: stagingDatasetCopy[descriptor.id]?.name || descriptor.name,
      sheetId: target.sheetId,
      viewId: target.viewId,
      baseId: target.baseId || stagingBaseId.value.trim() || null,
      openLink: target.openLink,
      fields: descriptor.fields,
      fieldDetails: descriptor.fieldDetails,
      keyFields,
      mode: keyFields.length > 0 ? 'upsert' : 'append',
    }
  }
  return objects
}

function buildStagingSourceObjects(): IntegrationSystemObject[] {
  return stagingDescriptors.value.flatMap((descriptor) => {
    const target = stagingOpenTargetById.value.get(descriptor.id)
    if (!target?.sheetId) return []
    return [{
      name: descriptor.id,
      label: stagingDatasetCopy[descriptor.id]?.name || descriptor.name,
      operations: ['read'],
      source: 'metasheet:staging',
      schema: descriptorToSchemaFields(descriptor),
    }]
  })
}

function preferredStagingSourceObjectId(): string {
  const targetPreferred = recommendedStagingSourceByTarget[targetObjectName.value] || ''
  const candidates = [
    targetPreferred,
    stagingSheetId.value,
    'standard_materials',
    stagingOpenTargets.value[0]?.id || '',
  ]
  for (const objectId of candidates) {
    if (!objectId) continue
    if (!stagingOpenTargetById.value.get(objectId)?.sheetId) continue
    if (!stagingDescriptors.value.some((descriptor) => descriptor.id === objectId)) continue
    return objectId
  }
  return ''
}

function buildMultitableTargetObjects(): IntegrationSystemObject[] {
  return stagingDescriptors.value.flatMap((descriptor) => {
    const target = stagingOpenTargetById.value.get(descriptor.id)
    if (!target?.sheetId) return []
    return [{
      name: descriptor.id,
      label: stagingDatasetCopy[descriptor.id]?.name || descriptor.name,
      operations: ['upsert'],
      target: 'metasheet:multitable',
      schema: descriptorToSchemaFields(descriptor),
    }]
  })
}

function buildMultitableOpenLink(sheetId: string, viewId: string, baseId?: string | null): string {
  const path = `/multitable/${encodeURIComponent(sheetId)}/${encodeURIComponent(viewId)}`
  const normalizedBaseId = typeof baseId === 'string' && baseId.trim() ? baseId.trim() : ''
  return normalizedBaseId ? `${path}?baseId=${encodeURIComponent(normalizedBaseId)}` : path
}

function normalizeStagingOpenTargets(result: IntegrationStagingInstallResult): IntegrationStagingOpenTarget[] {
  const targetsById = new Map((result.targets ?? []).map((target) => [target.id, target]))
  return Object.entries(result.sheetIds || {}).flatMap(([id, sheetId]) => {
    const target = targetsById.get(id)
    const viewId = target?.viewId || result.viewIds?.[id]
    const openLink = target?.openLink || result.openLinks?.[id]
    if (!sheetId || !viewId) return []
    const copy = stagingDatasetCopy[id]
    return [{
      id,
      name: target?.name || copy?.name || id,
      sheetId,
      viewId,
      baseId: target?.baseId || stagingBaseId.value.trim() || null,
      openLink: openLink || buildMultitableOpenLink(sheetId, viewId, target?.baseId || stagingBaseId.value.trim() || null),
    }]
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function numberMetric(value: unknown): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : ''
}

function safeEvidenceToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,80}$/i.test(value)
}

function valuesFreeTokenList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter(safeEvidenceToken) : []
}

function metricRowsFromCounts(counts: Record<string, number> | undefined, keys: string[]): Array<{ id: string, label: string, value: string }> {
  if (!counts) return []
  return keys
    .map((key) => {
      const value = counts[key]
      return typeof value === 'number' && Number.isFinite(value)
        ? { id: key, label: key, value: String(value) }
        : null
    })
    .filter((entry): entry is { id: string, label: string, value: string } => entry !== null)
}

function valuesFreeDeadLetterSummary(value: unknown): Record<string, number> {
  if (!isRecord(value)) return {}
  const out: Record<string, number> = {}
  for (const key of ['attempted', 'persisted', 'failed']) {
    const count = value[key]
    if (typeof count === 'number' && Number.isFinite(count)) out[key] = count
  }
  return out
}

function isLargeBomBoundedTableActionResult(result: IntegrationTableActionDryRunResult | null): boolean {
  if (!result) return false
  if (result.largeBom === true || result.status === 'large_bom_bounded') return true
  const evidence = isRecord(result.evidence) ? result.evidence : null
  const expansion = evidence && isRecord(evidence.expansion) ? evidence.expansion : null
  return expansion?.largeBom === true
}

const SECRET_EXPORT_KEY_PATTERN = /(^|[._-])(password|passwd|pwd|token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|api[_-]?key|secret|signature|sign|auth|authorization)([._-]|$)/i
const SECRET_EXPORT_TEXT_PATTERNS = [
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/ig,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
  /([?&](?:access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?id|api[_-]?key|secret|signature|sign|auth|password)=)([^&#\s]+)/ig,
]

function sanitizeExportCell(key: string, value: unknown): ExportCell {
  if (value === undefined) return null
  if (SECRET_EXPORT_KEY_PATTERN.test(key)) return '[redacted]'
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return SECRET_EXPORT_TEXT_PATTERNS.reduce((current, pattern) => current.replace(pattern, (_match, prefix) => {
    if (prefix === 'Bearer' || prefix === 'Basic') return `${prefix} [redacted]`
    if (typeof prefix === 'string' && prefix.startsWith('&')) return `${prefix}[redacted]`
    if (typeof prefix === 'string' && prefix.startsWith('?')) return `${prefix}[redacted]`
    return `${prefix || ''}[redacted]`
  }), text)
}

function flattenForExport(value: unknown, prefix: string, output: ExportRow = {}): ExportRow {
  if (!isRecord(value)) {
    output[prefix] = sanitizeExportCell(prefix, value)
    return output
  }
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (isRecord(child)) {
      flattenForExport(child, path, output)
    } else if (Array.isArray(child)) {
      output[path] = sanitizeExportCell(path, child)
    } else {
      output[path] = sanitizeExportCell(path, child)
    }
  }
  return output
}

function buildCleansedExportRows(result: IntegrationPipelineRunResult | null): ExportRow[] {
  const preview = isRecord(result?.preview) ? result.preview : null
  const records = Array.isArray(preview?.records) ? preview.records : []
  return records.filter(isRecord).map((record, index) => ({
    recordIndex: index + 1,
    ...flattenForExport(record.source, 'source'),
    ...flattenForExport(record.transformed, 'cleaned'),
    ...flattenForExport(record.targetPayload, 'payload'),
    ...flattenForExport(record.targetRequest, 'request'),
  }))
}

function isDryRunEmptyPreview(result: IntegrationPipelineRunResult): boolean {
  const preview = isRecord(result.preview) ? result.preview : null
  if (!preview) return false
  const records = Array.isArray(preview.records) ? preview.records : []
  const errors = Array.isArray(preview.errors) ? preview.errors : []
  return records.length === 0 && errors.length === 0
}

function buildExportHeaders(rows: ExportRow[]): string[] {
  const headers = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row)) headers.add(key)
  }
  return Array.from(headers)
}

function csvEscape(value: ExportCell): string {
  if (value === null || value === undefined) return ''
  const text = String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function downloadBlob(blob: Blob, fileName: string): void {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('当前环境不支持浏览器下载')
  }
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = fileName
  anchor.rel = 'noopener'
  anchor.style.display = 'none'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  if (typeof URL.revokeObjectURL === 'function') {
    window.setTimeout(() => URL.revokeObjectURL(url), 0)
  }
}

function timestampForFileName(): string {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

async function exportCleansedResult(): Promise<void> {
  const rows = cleansedExportRows.value
  if (rows.length === 0) {
    setStatus('请先运行 dry-run 生成可导出的清洗 preview', 'error')
    return
  }
  const headers = buildExportHeaders(rows)
  const baseName = `data-factory-cleansed-${savedPipelineId.value.trim() || stagingSheetId.value || 'preview'}-${timestampForFileName()}`
  try {
    if (cleansedExportFormat.value === 'xlsx') {
      const xlsxModule = (await import('xlsx')) as unknown as Parameters<typeof buildXlsxBuffer>[0]
      const buffer = buildXlsxBuffer(xlsxModule, {
        sheetName: 'cleansed-preview',
        headers,
        rows: rows.map((row) => headers.map((header) => row[header])),
      })
      downloadBlob(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), `${baseName}.xlsx`)
    } else {
      const csv = [
        headers.map(csvEscape).join(','),
        ...rows.map((row) => headers.map((header) => csvEscape(row[header])).join(',')),
      ].join('\n')
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `${baseName}.csv`)
    }
    setStatus(`已导出 ${rows.length} 条清洗结果`, 'success')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  }
}

function normalizeSystemSelections(): void {
  const runnableSources = runnableSourceSystems.value
  if (sourceSystemId.value && !sourceSystems.value.some((system) => system.id === sourceSystemId.value)) {
    sourceSystemId.value = runnableSources[0]?.id || ''
  }
  if (targetSystemId.value && !targetSystems.value.some((system) => system.id === targetSystemId.value)) {
    targetSystemId.value = targetSystems.value[0]?.id || ''
  }
  if (!sourceSystemId.value) sourceSystemId.value = runnableSources[0]?.id || ''
  if (!targetSystemId.value) targetSystemId.value = targetSystems.value[0]?.id || ''
}

async function refreshBootstrap(): Promise<void> {
  try {
    const resolvedScope = currentScope()
    const [adapterList, systemList, descriptorList] = await Promise.all([
      listIntegrationAdapters(),
      listWorkbenchExternalSystems(resolvedScope),
      listIntegrationStagingDescriptors(),
    ])
    adapters.value = adapterList
    if (!connectionDraft.kind) {
      connectionDraft.kind = adapterList.find((adapter) => !adapter.advanced)?.kind || adapterList[0]?.kind || ''
    }
    systems.value = systemList
    prunePlmCapabilities(systemList)
    stagingDescriptors.value = descriptorList
    normalizeSystemSelections()
    if (!stagingSheetId.value) stagingSheetId.value = descriptorList.find((descriptor) => descriptor.id === 'standard_materials')?.id || descriptorList[0]?.id || ''
    setStatus(`已加载 ${systemList.length} 个连接、${adapterList.length} 个适配器和 ${descriptorList.length} 个 staging 表`, 'success')
    void refreshPlmCapabilitiesForSystem(selectedSourceSystem.value)
    void refreshTableActions(resolvedScope)
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function refreshTableActions(resolvedScope = currentScope()): Promise<void> {
  try {
    const actionList = await listIntegrationTableActions(resolvedScope)
    tableActions.value = actionList
    if (!selectedTableActionId.value) {
      selectedTableActionId.value = actionList.find((action) => action.configured)?.actionId || actionList[0]?.actionId || ''
    }
    if (selectedTableActionId.value) void refreshTableActionConflictPolicies(selectedTableActionId.value)
  } catch {
    tableActions.value = []
    selectedTableActionId.value = ''
  }
}

async function refreshTableActionConflictPolicies(actionId = selectedTableActionId.value): Promise<void> {
  if (!actionId) {
    tableActionTableScopePolicies.value = null
    return
  }
  try {
    tableActionTableScopePolicies.value = await listIntegrationTableActionConflictPolicies(actionId, currentScope())
  } catch {
    tableActionTableScopePolicies.value = null
  }
}

function connectionStatusLabel(system: WorkbenchExternalSystem | null): string {
  if (!system) return '未选择'
  if (system.status === 'active') return system.lastTestedAt ? '已连接' : '可用'
  if (system.status === 'error') {
    if (!system.lastError) return '异常（点击"测试连接"重新激活）'
    const message = system.kind === K3_WISE_SQLSERVER_KIND
      ? sqlServerConnectionErrorSummary(system.lastError)
      : system.kind === DATA_SOURCE_BRIDGE_KIND
        ? friendlyConnectionErrorMessage(system.lastError)
        : system.lastError
    return `异常：${message}（点击"测试连接"重新激活）`
  }
  return '未启用'
}

function replaceSystem(updated: WorkbenchExternalSystem): void {
  const index = systems.value.findIndex((system) => system.id === updated.id)
  if (index >= 0) {
    systems.value.splice(index, 1, updated)
  } else {
    systems.value.push(updated)
  }
  void refreshPlmCapabilitiesForSystem(updated)
}

async function testSystem(side: WorkbenchSide): Promise<void> {
  const systemId = side === 'source' ? sourceSystemId.value : targetSystemId.value
  if (!systemId) {
    setStatus(`${side === 'source' ? '数据源' : '目标'}系统未选择`, 'error')
    return
  }
  const label = side === 'source' ? '数据源' : '目标'
  const requestSystem = selectedSystemForSide(side)
  const requestSystemKind = requestSystem?.kind || ''
  // Capture the status BEFORE the test so a recovery (error → active) can be reported explicitly —
  // result.system already carries the post-test status, so it can't tell us where we came from.
  const priorStatus = requestSystem?.status
  // 测试连接是这块屏幕上唯一一条能写到「列表回退来的租户级行」的写路径（服务端按行自己的作用域落库），
  // 所以它不被 connectionScopeWriteBlock 拦下，但要如实说出写到了哪一行——否则同一屏既说这行写不动，
  // 又把它的 status/last_tested_at/last_error 改掉。成功与失败都会写（失败是 active → error），所以两个分支都带上。
  // 注意取的是发请求前的 requestSystem：replaceSystem 之后的行来自服务端响应，不一定还在 systems 里。
  const scopeNote = externalSystemScopeTestWriteNote(requestSystem, currentScope())
  try {
    const result = await testExternalSystemConnection(systemId, currentScope())
    if (result.system) replaceSystem(result.system)
    if (result.ok) {
      setStatus(`${priorStatus === 'error' ? `${label}连接已恢复，已重新激活` : `${label}连接测试通过`}${scopeNote}`, 'success')
    } else {
      const failure = result.message || result.code || 'unknown error'
      const failureMessage = requestSystemKind === DATA_SOURCE_BRIDGE_KIND
        ? formatWorkbenchConnectionError(failure, 'test', side)
        : `${label}连接测试失败：${failure}`
      setStatus(`${failureMessage}${scopeNote}`, 'error')
    }
  } catch (error) {
    setStatus(formatSideConnectionError(error, 'test', side, requestSystemKind), 'error')
  }
}

async function loadObjects(side: WorkbenchSide): Promise<void> {
  const systemId = side === 'source' ? sourceSystemId.value : targetSystemId.value
  if (!systemId) {
    setStatus(`${side === 'source' ? '数据源' : '目标'}系统未选择`, 'error')
    return
  }
  const requestSystemKind = selectedSystemForSide(side)?.kind || ''
  try {
    const listed = await listExternalSystemObjects(systemId, currentScope())
    // A list the server cut short ends with a sentence instead of one more object.
    const objects = listed.filter((object) => typeof object !== 'string')
    if (side === 'source') {
      sourceObjects.value = objects
      sourceObjectName.value = objects[0]?.name || ''
    } else {
      targetObjects.value = objects
      targetObjectName.value = objects[0]?.name || ''
    }
    if (objects.length > 0) await loadSchema(side)
    const datasets = side === 'source' ? '来源数据集' : '目标数据集'
    setStatus(objects.length < listed.length
      ? `${datasets}太多，只列出了前 ${objects.length} 个`
      : `已加载 ${objects.length} 个${datasets}`, 'success')
  } catch (error) {
    setStatus(formatSideConnectionError(error, 'objects', side, requestSystemKind), 'error')
  }
}

function handleSourceSystemChange(): void {
  sourceObjects.value = []
  sourceObjectName.value = ''
  sourceSchema.value = { object: '', fields: [] }
  sourceSchemaSystemId.value = ''
}

async function handleSourceObjectChange(): Promise<void> {
  const requestSystemKind = selectedSourceSystem.value?.kind || ''
  sourceSchema.value = { object: '', fields: [] }
  sourceSchemaSystemId.value = ''
  try {
    await loadSchema('source')
  } catch (error) {
    setStatus(formatSideConnectionError(error, 'schema', 'source', requestSystemKind), 'error')
  }
}

async function loadSchema(side: WorkbenchSide): Promise<void> {
  const systemId = side === 'source' ? sourceSystemId.value : targetSystemId.value
  const objectName = side === 'source' ? sourceObjectName.value : targetObjectName.value
  if (!systemId || !objectName) return
  const schema = await getExternalSystemSchema(systemId, {
    ...currentScope(),
    object: objectName,
  })
  if (side === 'source') {
    sourceSchema.value = schema
    sourceSchemaSystemId.value = systemId
  } else {
    targetSchema.value = schema
    seedMappingsFromTargetSchema(schema.fields)
  }
}

async function installStagingTables(): Promise<void> {
  const requestedProjectId = stagingProjectId.value.trim()
  installingStaging.value = true
  stagingInstallResultText.value = ''
  try {
    const result = await installIntegrationStaging({
      ...currentScope(),
      ...(requestedProjectId ? { projectId: requestedProjectId } : {}),
      baseId: stagingBaseId.value.trim() || null,
    })
    const resolvedProjectId = (result.projectId || requestedProjectId || defaultStagingProjectId()).trim()
    if (resolvedProjectId) stagingProjectId.value = resolvedProjectId
    stagingOpenTargets.value = normalizeStagingOpenTargets(result)
    stagingInstallResultText.value = JSON.stringify({
      projectId: result.projectId || resolvedProjectId,
      sheetIds: result.sheetIds,
      viewIds: result.viewIds || {},
      targets: stagingOpenTargets.value,
      warnings: result.warnings,
    }, null, 2)
    await refreshBootstrap()
    const preferredSourceId = preferredStagingSourceObjectId()
    if (preferredSourceId) {
      await activateStagingAsSource(
        preferredSourceId,
        result.warnings.length > 0
          ? `清洗表已创建，存在 ${result.warnings.length} 条警告；已自动设置 staging 多维表为 Dry-run 来源`
          : '清洗表已创建，并已自动设置 staging 多维表为 Dry-run 来源',
      )
    } else {
      setStatus(result.warnings.length > 0 ? `清洗表已创建，存在 ${result.warnings.length} 条警告` : '清洗表已创建，可打开多维表处理数据', result.warnings.length > 0 ? 'idle' : 'success')
    }
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    installingStaging.value = false
  }
}

async function useStagingAsSource(objectId: string): Promise<void> {
  await activateStagingAsSource(objectId)
}

async function useRecommendedStagingSource(): Promise<void> {
  const objectId = recommendedStagingSourceObject.value
  if (!objectId) return
  await activateStagingAsSource(objectId, `已按目标模板切换到 ${stagingDatasetCopy[objectId]?.name || objectId} 作为 Dry-run 来源`)
}

async function activateStagingAsSource(objectId: string, successMessage?: string): Promise<void> {
  const descriptor = stagingDescriptors.value.find((item) => item.id === objectId) || null
  const target = stagingOpenTargetById.value.get(objectId)
  if (!descriptor || !target?.sheetId) {
    setStatus('请先创建清洗表，确认该 staging 表已有 sheetId / open link 后再作为来源。', 'error')
    return
  }
  const projectId = effectiveStagingProjectId()
  const objects = buildStagingSourceObjectsConfig()
  if (!objects[objectId]) {
    setStatus('当前 staging 表缺少 sheetId，不能作为 dry-run 来源。', 'error')
    return
  }
  const systemId = stagingSourceSystemId(projectId)
  if (refuseScopeBlockedEnsureWrite(systemId, '把 staging 多维表设为 Dry-run 来源')) return
  try {
    const system = await upsertWorkbenchExternalSystem({
      ...currentScope(),
      id: systemId,
      projectId,
      name: 'MetaSheet staging 多维表',
      kind: 'metasheet:staging',
      role: 'source',
      status: 'active',
      config: {
        projectId,
        baseId: stagingBaseId.value.trim() || target.baseId || null,
        objects,
      },
      capabilities: {
        read: true,
        stagingSource: true,
        dryRunFriendly: true,
      },
    })
    replaceSystem(system)
    sourceSystemId.value = system.id
    sourceObjects.value = buildStagingSourceObjects()
    sourceObjectName.value = objectId
    sourceSchemaSystemId.value = system.id
    sourceSchema.value = {
      object: objectId,
      fields: descriptorToSchemaFields(descriptor),
      raw: {
        sheetId: target.sheetId,
        viewId: target.viewId,
        openLink: target.openLink,
      },
    }
    setStatus(successMessage || `已将 ${stagingDatasetCopy[objectId]?.name || descriptor.name} 设为 Dry-run 来源`, 'success')
  } catch (error) {
    setStatus(connectionWriteErrorText(error, '把 staging 多维表设为 Dry-run 来源'), 'error')
  }
}

async function useStagingAsTarget(objectId: string): Promise<void> {
  const descriptor = stagingDescriptors.value.find((item) => item.id === objectId) || null
  const target = stagingOpenTargetById.value.get(objectId)
  if (!descriptor || !target?.sheetId) {
    setStatus('请先创建清洗表，确认该多维表已有 sheetId / open link 后再作为目标。', 'error')
    return
  }
  const projectId = effectiveStagingProjectId()
  const objects = buildMultitableTargetObjectsConfig()
  const objectConfig = objects[objectId]
  if (!objectConfig) {
    setStatus('当前多维表缺少 sheetId，不能作为写回目标。', 'error')
    return
  }
  const systemId = multitableTargetSystemId(projectId)
  if (refuseScopeBlockedEnsureWrite(systemId, '把多维表设为写回目标')) return
  try {
    const system = await upsertWorkbenchExternalSystem({
      ...currentScope(),
      id: systemId,
      projectId,
      name: 'MetaSheet 目标多维表',
      kind: 'metasheet:multitable',
      role: 'target',
      status: 'active',
      config: {
        projectId,
        baseId: stagingBaseId.value.trim() || target.baseId || null,
        objects,
      },
      capabilities: {
        write: true,
        multitableTarget: true,
        append: true,
        upsert: true,
      },
    })
    replaceSystem(system)
    targetSystemId.value = system.id
    targetObjects.value = buildMultitableTargetObjects()
    targetObjectName.value = objectId
    targetSchema.value = {
      object: objectId,
      fields: descriptorToSchemaFields(descriptor),
      raw: {
        sheetId: target.sheetId,
        viewId: target.viewId,
        openLink: target.openLink,
        keyFields: objectConfig.keyFields || [],
        mode: objectConfig.mode || 'append',
      },
    }
    if (mappings.value.length === 0) seedMappingsFromTargetSchema(targetSchema.value.fields)
    setStatus(`已将 ${stagingDatasetCopy[objectId]?.name || descriptor.name} 设为写回目标`, 'success')
  } catch (error) {
    setStatus(connectionWriteErrorText(error, '把多维表设为写回目标'), 'error')
  }
}

function sourceFieldOptionText(option: SourceFieldOption): string {
  if (option.type) return `${option.label} · ${option.type}`
  return option.label
}

function sourceFieldOptionsForValue(value: string): SourceFieldOption[] {
  const currentValue = value.trim()
  if (!currentValue || sourceFieldOptions.value.some((option) => option.value === currentValue)) {
    return sourceFieldOptions.value
  }
  return [
    {
      value: currentValue,
      label: `当前值 · ${currentValue}（未在来源 schema 中）`,
      type: '',
      stale: true,
    },
    ...sourceFieldOptions.value,
  ]
}

function sourceFieldOptionsForMapping(mapping: EditableMapping): SourceFieldOption[] {
  return sourceFieldOptionsForValue(mapping.sourceField)
}

function guessSourceField(targetField: string): string {
  const known: Record<string, string> = {
    FNumber: 'code',
    FName: 'name',
    FModel: 'spec',
    FBaseUnitID: 'uom',
    FUnitID: 'uom',
    FQty: 'quantity',
    FEntryID: 'sequence',
    FParentItemNumber: 'parentCode',
    FChildItemNumber: 'childCode',
  }
  if (known[targetField]) return known[targetField]
  return targetField.replace(/^F/, '').replace(/Number$/, 'Code')
}

function seedMappingsFromTargetSchema(fields: IntegrationObjectSchemaField[]): void {
  if (mappings.value.length > 0 || fields.length === 0) return
  mappings.value = fields.slice(0, 8).map((field, index) => ({
    id: `mapping_${index}_${field.name}`,
    sourceField: guessSourceField(field.name),
    targetField: field.name,
    transformFn: field.type === 'number' ? 'toNumber' : 'trim',
    dictMapText: '',
    required: field.required === true,
    minValueText: '',
    maxValueText: '',
  }))
}

function addMapping(): void {
  mappings.value.push({
    id: `mapping_${Date.now()}_${mappings.value.length}`,
    sourceField: '',
    targetField: '',
    transformFn: '',
    dictMapText: '',
    required: false,
    minValueText: '',
    maxValueText: '',
  })
}

function removeMapping(index: number): void {
  mappings.value.splice(index, 1)
}

function parseDictionaryMap(text: string): Record<string, string> {
  const trimmed = text.trim()
  if (!trimmed) throw new Error('dictMap 字典映射不能为空')
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('dictMap JSON 必须是对象')
    }
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, String(value)]))
  }
  const entries = trimmed.split(/\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const separatorIndex = line.indexOf('=')
    if (separatorIndex <= 0) throw new Error('dictMap 每行必须使用 source=target 格式')
    const key = line.slice(0, separatorIndex).trim()
    const value = line.slice(separatorIndex + 1).trim()
    if (!key || !value) throw new Error('dictMap 每行必须同时包含 source 和 target')
    return [key, value] as const
  })
  return Object.fromEntries(entries)
}

function parseTransform(mapping: EditableMapping): unknown {
  if (!mapping.transformFn) return undefined
  if (mapping.transformFn === 'dictMap') {
    return {
      fn: 'dictMap',
      map: parseDictionaryMap(mapping.dictMapText),
    }
  }
  return { fn: mapping.transformFn }
}

function parseOptionalNumber(value: string, label: string): number | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const numeric = Number(trimmed)
  if (!Number.isFinite(numeric)) throw new Error(`${label} 必须是数字`)
  return numeric
}

function buildValidationRules(mapping: EditableMapping): Array<Record<string, unknown>> | undefined {
  const validation: Array<Record<string, unknown>> = []
  if (mapping.required) validation.push({ type: 'required' })
  const min = parseOptionalNumber(mapping.minValueText, 'min')
  const max = parseOptionalNumber(mapping.maxValueText, 'max')
  if (min !== undefined) validation.push({ type: 'min', value: min })
  if (max !== undefined) validation.push({ type: 'max', value: max })
  return validation.length > 0 ? validation : undefined
}

function buildMappings(): IntegrationFieldMapping[] {
  return mappings.value
    .filter((mapping) => mapping.sourceField.trim() && mapping.targetField.trim())
    .map((mapping, index) => {
      return {
        sourceField: mapping.sourceField.trim(),
        targetField: mapping.targetField.trim(),
        transform: parseTransform(mapping),
        validation: buildValidationRules(mapping),
        sortOrder: index,
      }
    })
}

function parseList(value: string): string[] {
  return Array.from(new Set(value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean)))
}

function parseOptionalPositiveInteger(value: string): number | undefined {
  const trimmed = value.trim()
  if (!trimmed) return undefined
  const numeric = Number(trimmed)
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new Error('Dry-run 样本数必须是正整数')
  }
  return numeric
}

function buildWatermarkConfig(): Record<string, string> | undefined {
  if (!showWatermarkConfig.value) return undefined
  if (watermarkConfigError.value) throw new Error(watermarkConfigError.value)
  const config: Record<string, string> = {
    type: watermarkType.value,
    field: watermarkField.value.trim(),
  }
  if (watermarkType.value === 'updated_at' && watermarkTiebreaker.value.trim()) {
    config.tiebreaker = watermarkTiebreaker.value.trim()
  }
  return config
}

function defaultPipelineName(): string {
  const sourceName = selectedSourceSystem.value?.name || sourceSystemId.value || 'source'
  const targetName = selectedTargetSystem.value?.name || targetSystemId.value || 'target'
  return `${sourceName}:${sourceObjectName.value || 'object'} -> ${targetName}:${targetObjectName.value || 'object'}`
}

function transformLabel(value: TransformFn): string {
  return transformOptions.find((option) => option.value === value)?.label || '原样'
}

function mappingSummary(mapping: EditableMapping, index: number): string {
  const source = mapping.sourceField.trim() || `来源字段 ${index + 1}`
  const target = mapping.targetField.trim() || `目标字段 ${index + 1}`
  return `${source} -> ${target}`
}

function mappingDetail(mapping: EditableMapping): string {
  const parts = [transformLabel(mapping.transformFn)]
  if (mapping.required) parts.push('必填')
  if (mapping.minValueText.trim() || mapping.maxValueText.trim()) parts.push('数值范围')
  if (mapping.transformFn === 'dictMap') parts.push('字典映射')
  return parts.join(' · ')
}

function useGeneratedPipelineName(): void {
  pipelineName.value = generatedPipelineName.value
}

function selectedTemplateMeta(): Record<string, unknown> {
  const template = selectedTargetObject.value?.template || targetSchema.value.template || {}
  return {
    id: typeof template.id === 'string' ? template.id : undefined,
    version: typeof template.version === 'string' ? template.version : undefined,
    documentType: targetObjectName.value,
    bodyKey: typeof template.bodyKey === 'string' ? template.bodyKey : 'Data',
    endpointPath: typeof template.endpointPath === 'string' ? template.endpointPath : undefined,
  }
}

function buildPipelinePayload() {
  const resolvedScope = currentScope()
  const fieldMappings = buildMappings()
  const idempotencyKeyFields = parseList(idempotencyFieldsText.value)
  if (!sourceSystemId.value) throw new Error('请选择数据源系统')
  if (!targetSystemId.value) throw new Error('请选择目标系统')
  if (!sourceObjectName.value) throw new Error('请选择来源数据集')
  if (!targetObjectName.value) throw new Error('请选择目标数据集')
  if (stagingTargetMismatchNotice.value) throw new Error(stagingTargetMismatchNotice.value)
  if (fieldMappings.length === 0) throw new Error('请至少配置一条清洗映射规则')
  if (idempotencyKeyFields.length === 0) throw new Error('请至少配置一个幂等字段')

  const templateMeta = selectedTemplateMeta()
  const hasTemplate = typeof templateMeta.id === 'string' || typeof templateMeta.endpointPath === 'string'
  const watermarkConfig = buildWatermarkConfig()
  return {
    ...(savedPipelineId.value.trim() ? { id: savedPipelineId.value.trim() } : {}),
    ...resolvedScope,
    name: pipelineName.value.trim() || defaultPipelineName(),
    description: 'Data factory pipeline. Business data is cleansed in MetaSheet tables; this pipeline stores mapping and execution policy only.',
    sourceSystemId: sourceSystemId.value,
    sourceObject: sourceObjectName.value,
    targetSystemId: targetSystemId.value,
    targetObject: targetObjectName.value,
    stagingSheetId: stagingSheetId.value.trim() || null,
    mode: pipelineMode.value,
    status: 'active' as const,
    idempotencyKeyFields,
    options: {
      target: {
        autoSubmit: false,
        autoAudit: false,
      },
      workbench: {
        source: 'generic-integration-workbench',
        version: 'v1',
      },
      ...(watermarkConfig ? { watermark: watermarkConfig } : {}),
      ...(hasTemplate ? { k3Template: templateMeta } : {}),
    },
    fieldMappings,
  }
}

function buildObservationQuery(status?: string) {
  const pipelineId = savedPipelineId.value.trim()
  if (!pipelineId) throw new Error('请先保存 Pipeline，或粘贴已有 Pipeline ID')
  return {
    ...currentScope(),
    pipelineId,
    ...(status ? { status } : {}),
    limit: 5,
  }
}

async function refreshPipelineObservation(silent = false): Promise<void> {
  observingPipeline.value = true
  try {
    const [runs, openDeadLetters] = await Promise.all([
      listIntegrationPipelineRuns(buildObservationQuery()),
      listIntegrationDeadLetters(buildObservationQuery('open')),
    ])
    pipelineRuns.value = runs
    deadLetters.value = openDeadLetters
    if (!silent) setStatus('Pipeline 运行记录已刷新', 'success')
  } catch (error) {
    if (!silent) setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    observingPipeline.value = false
  }
}

function runRowSummaries(run: IntegrationPipelineRun): IntegrationTargetWriteSummary[] {
  const summaries = run.details?.targetWriteSummaries
  return Array.isArray(summaries) ? summaries : []
}

function isRunExpanded(runId: string): boolean {
  return expandedRunIds.value.has(runId)
}

function toggleRunSummaries(runId: string): void {
  const next = new Set(expandedRunIds.value)
  if (next.has(runId)) next.delete(runId)
  else next.add(runId)
  expandedRunIds.value = next
}

// SC-04 (read-only): one run's detail, fetched on demand from GET /api/integration/runs/:runId.
// Observation only — no replay/retry/write affordance is added here. The dialog reads the SINGLE
// read rather than the already-listed row on purpose: the list is capped at 5 and status/finishedAt
// move after a run starts, so the detail must be able to show state the cached list row predates.
function closeRunDetail(): void {
  runDetailId.value = ''
  runDetail.value = null
  runDetailError.value = ''
  runDetailLoadingOwners.clear()
  runDetailLoading.value = false
  // Bump the token so an answer still in flight cannot re-open a dialog the user just closed.
  runDetailRequestId += 1
  resetRunProvenance()
  stopRunDetailPolling()
}

// Q4b: the only place the timer is ever cleared. Called on close, on unmount, on RUN_NOT_FOUND,
// and the moment a poll or manual refresh observes a terminal status — never left to expire on
// its own, since setInterval keeps firing forever otherwise.
function stopRunDetailPolling(): void {
  if (runDetailPollTimer !== null) {
    clearInterval(runDetailPollTimer)
    runDetailPollTimer = null
  }
  runDetailPolling.value = false
}

// Arms the timer only when there is an open dialog showing a non-terminal run and none is already
// running — idempotent on purpose, since both openRunDetail and every successful refresh call it.
function scheduleRunDetailPollingIfNeeded(): void {
  if (runDetailDisposed || !runDetailId.value || isTerminalRunStatus(runDetail.value?.status)) {
    stopRunDetailPolling()
    return
  }
  if (runDetailPollTimer !== null) return
  runDetailPolling.value = true
  runDetailPollTimer = setInterval(() => {
    void refreshRunDetail(false)
  }, RUN_DETAIL_POLL_MS)
}

// Q4b: the single re-fetch path both the timer tick and the dialog's manual refresh button call.
// `showLoading` is the only behavioral difference between the two callers: a manual click may
// show the loading hint and surface a fetch error, a silent background tick must never flash the
// loading state over content the operator is reading, nor replace a good last-known run with an
// error banner over one flaky poll — it just tries again next tick, and only gives up (stopping
// the timer) on RUN_NOT_FOUND, the one code that means "will never succeed again".
async function refreshRunDetail(showLoading: boolean): Promise<void> {
  if (!runDetailId.value) return
  runDetailRequestId += 1
  const requestId = runDetailRequestId
  const runId = runDetailId.value
  if (showLoading) {
    runDetailLoadingOwners.add(requestId)
    runDetailLoading.value = true
  }
  try {
    const run = await getIntegrationRun(runId, currentScope())
    if (requestId !== runDetailRequestId) return
    runDetail.value = run
    runDetailError.value = ''
    if (runProvenanceExpanded.value) {
      await refreshRunProvenanceQuietly(runId)
      // N1: the dialog may have been closed (or the view unmounted) during the re-pull.
      if (requestId !== runDetailRequestId) return
    }
    scheduleRunDetailPollingIfNeeded()
  } catch (error) {
    if (requestId !== runDetailRequestId) return
    if (showLoading || integrationApiErrorCode(error) === 'RUN_NOT_FOUND') {
      runDetailError.value = runDetailErrorCopy(error)
      stopRunDetailPolling()
    }
    // A silent background tick's own transient failure otherwise keeps the last good state on
    // screen and the timer keeps trying — one flaky poll must not blank out a working dialog.
  } finally {
    // N2: release THIS request's loading ownership whether or not a newer read superseded it.
    if (showLoading) releaseRunDetailLoading(requestId)
  }
}

// Q4b: re-reads the already-expanded provenance timeline alongside a run refresh, without the
// loading flag or error banner toggleRunProvenance's explicit expand uses — a background refresh
// must not flicker a "loading…" state over a timeline the operator is already reading, and a
// transient failure here should not blank a good timeline (the next tick tries again).
async function refreshRunProvenanceQuietly(runId: string): Promise<void> {
  runProvenanceRequestId += 1
  const requestId = runProvenanceRequestId
  // f-prov200: this re-read REPLACES the timeline with its first page, so a "load more" still in
  // flight now extends a timeline that no longer exists — its answer is fenced out by the token
  // above, and its button must not stay stuck in the loading state waiting for it. (A "load more"
  // clicked AFTER this point captures the new token; loadMoreRunProvenance fences that one by the
  // timeline it was issued for.)
  runProvenanceLoadingMore.value = false
  try {
    const page = await getIntegrationRunProvenance(runId, currentScope())
    if (requestId !== runProvenanceRequestId) return
    applyRunProvenancePage(page, 'replace')
  } catch {
    // Keep the last known good timeline; this is a background refresh, not the explicit toggle.
  }
}

// f-prov200: the ONE place a provenance page lands. Entries and the page's disclosure are written
// together, so the truncation notice always describes exactly the entries on screen. 'append'
// keeps only events strictly after the last one already shown — a server that answered the same
// page twice cannot duplicate events in the timeline.
function applyRunProvenancePage(page: IntegrationRunProvenancePage, mode: 'replace' | 'append'): void {
  if (mode === 'replace') {
    runProvenanceEntries.value = page.items
  } else {
    const current = runProvenanceEntries.value
    const lastIndex = current.length > 0 ? current[current.length - 1].eventIndex : -Infinity
    runProvenanceEntries.value = current.concat(page.items.filter((entry) => entry.eventIndex > lastIndex))
  }
  runProvenanceTotal.value = page.total
  runProvenanceTruncated.value = page.truncated
  runProvenanceNextCursor.value = page.nextCursor
  runProvenanceLoadMoreError.value = ''
}

// Q4a: the provenance section belongs to ONE run. Resetting it on every open/close is what stops
// run A's timeline from being shown under run B's header after a fast 详情→关闭→详情 sequence.
function resetRunProvenance(): void {
  runProvenanceExpanded.value = false
  runProvenanceLoading.value = false
  runProvenanceError.value = ''
  runProvenanceEntries.value = []
  runProvenanceTotal.value = null
  runProvenanceTruncated.value = false
  runProvenanceNextCursor.value = null
  runProvenanceLoadingMore.value = false
  runProvenanceLoadMoreError.value = ''
  runProvenanceRequestId += 1
}

// Branch on the machine-readable CODE, never on the server's prose: a re-worded message or a
// backend running under another locale must not make these two states fall through to the raw
// message (the same failure mode as the PG-locale English-prose guards). Anything else keeps the
// server message, which parseIntegrationResponse already produced.
function runDetailErrorCopy(error: unknown): string {
  const code = integrationApiErrorCode(error)
  if (code === 'RUN_NOT_FOUND') {
    return bi(
      '运行不存在或不可见（可能属于其它租户/工作区，或已被清理）。',
      'This run does not exist or is not visible in your scope.',
    )
  }
  if (code === 'RUN_READ_NOT_IMPLEMENTED') {
    return bi(
      '当前版本未启用单条运行详情读取。',
      'Single-run detail read is not enabled in this version.',
    )
  }
  return error instanceof Error ? error.message : String(error)
}

async function openRunDetail(runId: string): Promise<void> {
  if (!runId) return
  runDetailRequestId += 1
  const requestId = runDetailRequestId
  runDetailId.value = runId
  runDetail.value = null
  runDetailError.value = ''
  runDetailLoadingOwners.clear()
  runDetailLoadingOwners.add(requestId)
  runDetailLoading.value = true
  resetRunProvenance()
  try {
    // Same scope the list query used — currentScope() is the single source for both, so the
    // detail can never be looked up in a workspace the row was not listed under.
    const run = await getIntegrationRun(runId, currentScope())
    if (requestId !== runDetailRequestId) return
    runDetail.value = run
    scheduleRunDetailPollingIfNeeded()
  } catch (error) {
    if (requestId !== runDetailRequestId) return
    runDetailError.value = runDetailErrorCopy(error)
  } finally {
    releaseRunDetailLoading(requestId)
  }
}

// details is the run's JSONB as persisted; it is rendered read-only as pretty JSON (the same
// affordance the row-level results already use) and nothing here can edit or resubmit it.
// '' means "loaded but carries no detail payload" — the dialog's empty state.
const runDetailPayloadText = computed(() => {
  const details = runDetail.value?.details
  if (!details || typeof details !== 'object' || Object.keys(details).length === 0) return ''
  return JSON.stringify(details, null, 2)
})

// Q4a (read-only): the open run's provenance timeline. Lazy — the first expand issues the single
// GET, a collapse/re-expand reuses what was fetched, and nothing here writes, replays or retries.
// A second toggle while the first GET is in flight is fenced by the same monotonic-token pattern
// the detail read uses, so a slow answer cannot paint into a section that was already collapsed
// or into a different run's dialog.
async function toggleRunProvenance(): Promise<void> {
  if (!runDetailId.value) return
  if (runProvenanceExpanded.value) {
    runProvenanceExpanded.value = false
    return
  }
  runProvenanceExpanded.value = true
  // Already loaded once for THIS run (resetRunProvenance clears it when the run changes).
  if (runProvenanceEntries.value.length > 0 || runProvenanceError.value) return
  runProvenanceRequestId += 1
  const requestId = runProvenanceRequestId
  const runId = runDetailId.value
  // f-prov200: like refreshRunProvenanceQuietly, this read REPLACES the timeline and its token bump
  // fences out any 加载更多 still in flight — so that orphaned request must not keep the button
  // stuck in its loading state (its own finally no longer owns the flag).
  runProvenanceLoadingMore.value = false
  runProvenanceLoading.value = true
  try {
    // Same scope the detail read used — currentScope() is the single source, so the timeline can
    // never be looked up in a workspace the run was not read under.
    const page = await getIntegrationRunProvenance(runId, currentScope())
    if (requestId !== runProvenanceRequestId) return
    applyRunProvenancePage(page, 'replace')
  } catch (error) {
    if (requestId !== runProvenanceRequestId) return
    runProvenanceError.value = runProvenanceErrorCopy(error)
  } finally {
    if (requestId === runProvenanceRequestId) runProvenanceLoading.value = false
  }
}

// f-prov200: the timeline is incomplete when the last page said so (truncated — fail-closed in
// the service when the answer did not say) OR when the server's own count exceeds what is on
// screen. Either alone is enough to show the notice; neither is inferred from entries.length.
const runProvenanceIncomplete = computed(() => {
  if (runProvenanceTruncated.value) return true
  const total = runProvenanceTotal.value
  return total !== null && total > runProvenanceEntries.value.length
})

const runProvenanceCanLoadMore = computed(() => runProvenanceIncomplete.value && runProvenanceNextCursor.value !== null)

// '' (no notice) only when the timeline on screen is known to be complete.
const runProvenanceTruncationNotice = computed(() => {
  if (!runProvenanceIncomplete.value) return ''
  const shown = runProvenanceEntries.value.length
  const total = runProvenanceTotal.value
  if (total !== null && total > shown) {
    return bi(
      `时间线未显示完整：已显示 ${shown} 条，共 ${total} 条溯源事件。`,
      `Timeline incomplete: showing ${shown} of ${total} provenance events.`,
    )
  }
  return bi(
    `时间线可能未显示完整：已显示 ${shown} 条溯源事件，后面可能还有更多。`,
    `Timeline may be incomplete: showing ${shown} provenance events; more may follow.`,
  )
})

// f-prov200 (read-only): append the next page after the last event on screen. Does NOT bump the
// request token — it extends the current timeline rather than replacing it — but it captures the
// token, so a reset (close/re-open) or a replacing re-read ISSUED BEFORE this click fences its
// answer out instead of letting run A's next page append under run B.
//
// The token alone is not enough: a polling re-read that is already in flight has bumped the token
// before the click, so the click captures the NEW token while the old timeline (and its cursor)
// is still on screen. If that re-read lands first it replaces the timeline with page one, and a
// token-only fence would then append the old cursor's page after it — a silent gap in the middle
// and no cursor left to recover it. So the page is also fenced against the exact timeline it was
// issued for: every write to the timeline assigns a NEW array (a replace lands page.items, an
// append concatenates, a reset clears), so an unchanged reference means nothing has landed since
// the cursor was read, and the page continues exactly the events on screen.
async function loadMoreRunProvenance(): Promise<void> {
  const cursor = runProvenanceNextCursor.value
  const runId = runDetailId.value
  if (!runId || !cursor || runProvenanceLoadingMore.value) return
  const requestId = runProvenanceRequestId
  const issuedFor = runProvenanceEntries.value
  const stillExtendsIssuedTimeline = () => requestId === runProvenanceRequestId && runProvenanceEntries.value === issuedFor
  runProvenanceLoadingMore.value = true
  runProvenanceLoadMoreError.value = ''
  try {
    const page = await getIntegrationRunProvenance(runId, currentScope(), { cursor })
    if (!stillExtendsIssuedTimeline()) return
    applyRunProvenancePage(page, 'append')
  } catch (error) {
    // A failed page of a timeline that was replaced meanwhile says nothing about the one on screen.
    if (!stillExtendsIssuedTimeline()) return
    // The events already on screen stay, and so does the notice + button: a failed page is
    // retryable and must not make the timeline look complete.
    runProvenanceLoadMoreError.value = runProvenanceErrorCopy(error)
  } finally {
    // The loading flag is owned per token, not per timeline: a page discarded because a re-read
    // replaced the timeline must still release the button so the NEW timeline can be paged.
    if (requestId === runProvenanceRequestId) runProvenanceLoadingMore.value = false
  }
}

// Same discipline as runDetailErrorCopy: branch on the machine-readable CODE, never on server
// prose, so a re-worded or differently-localized backend message cannot kill these states.
function runProvenanceErrorCopy(error: unknown): string {
  const code = integrationApiErrorCode(error)
  if (code === 'RUN_NOT_FOUND') {
    return bi(
      '运行不存在或不可见（可能属于其它租户/工作区，或已被清理）。',
      'This run does not exist or is not visible in your scope.',
    )
  }
  if (code === 'PROVENANCE_READ_NOT_IMPLEMENTED' || code === 'RUN_READ_NOT_IMPLEMENTED') {
    return bi(
      '当前版本未启用运行溯源事件读取。',
      'Per-run provenance read is not enabled in this version.',
    )
  }
  return error instanceof Error ? error.message : String(error)
}

// DF-N2-3 (read-only): a dead-letter's row (idempotency key) is the only typed rowId
// in this panel. Expanding fetches that row's cross-run provenance timeline once via
// the DF-N2-2c by-rowId GET; pipelineId is passed to avoid cross-pipeline key
// collisions. This is observation only — never a write, replay, or retry.
function canViewRowProvenance(deadLetter: IntegrationDeadLetter): boolean {
  return typeof deadLetter.idempotencyKey === 'string' && deadLetter.idempotencyKey.trim().length > 0
}

function isRowProvenanceExpanded(deadLetterId: string): boolean {
  return expandedDeadLetterProvenanceIds.value.has(deadLetterId)
}

function isRowProvenanceLoading(deadLetterId: string): boolean {
  return rowProvenanceLoadingIds.value.has(deadLetterId)
}

function rowProvenanceTimeline(deadLetterId: string): IntegrationProvenanceTimelineEntry[] {
  return rowProvenanceByDeadLetterId.value.get(deadLetterId) ?? []
}

function rowProvenanceError(deadLetterId: string): string {
  return rowProvenanceErrorById.value.get(deadLetterId) ?? ''
}

// Compact, names-safe summary of the already-redacted attrs (no raw payload dump).
function rowProvenanceAttrsSummary(attrs: Record<string, unknown> | undefined): string {
  if (!attrs || typeof attrs !== 'object') return ''
  const parts: string[] = []
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined) continue
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value)
    parts.push(`${key}=${text.length > 60 ? `${text.slice(0, 60)}…` : text}`)
    if (parts.length >= 4) break
  }
  const remaining = Object.keys(attrs).length - parts.length
  return remaining > 0 ? `${parts.join(' · ')} · +${remaining}` : parts.join(' · ')
}

async function toggleDeadLetterProvenance(deadLetter: IntegrationDeadLetter): Promise<void> {
  // No rowId (idempotency key) → nothing to look up (the toggle is disabled in the
  // UI too); guard before toggling so a no-key row never opens an empty panel.
  if (!canViewRowProvenance(deadLetter)) return
  const next = new Set(expandedDeadLetterProvenanceIds.value)
  if (next.has(deadLetter.id)) {
    next.delete(deadLetter.id)
    expandedDeadLetterProvenanceIds.value = next
    return
  }
  next.add(deadLetter.id)
  expandedDeadLetterProvenanceIds.value = next
  // Fetch once per row; re-expanding a collapsed row reuses the cached timeline.
  if (rowProvenanceByDeadLetterId.value.has(deadLetter.id)) return
  const loading = new Set(rowProvenanceLoadingIds.value)
  loading.add(deadLetter.id)
  rowProvenanceLoadingIds.value = loading
  const clearedError = new Map(rowProvenanceErrorById.value)
  clearedError.delete(deadLetter.id)
  rowProvenanceErrorById.value = clearedError
  try {
    const entries = await listIntegrationProvenanceByRow({
      ...currentScope(),
      rowId: String(deadLetter.idempotencyKey),
      pipelineId: deadLetter.pipelineId,
    })
    const map = new Map(rowProvenanceByDeadLetterId.value)
    map.set(deadLetter.id, entries)
    rowProvenanceByDeadLetterId.value = map
  } catch (error) {
    const map = new Map(rowProvenanceErrorById.value)
    map.set(deadLetter.id, error instanceof Error ? error.message : String(error))
    rowProvenanceErrorById.value = map
  } finally {
    const done = new Set(rowProvenanceLoadingIds.value)
    done.delete(deadLetter.id)
    rowProvenanceLoadingIds.value = done
  }
}

// Two-step confirm before any live replay. Replay re-runs the pipeline with the
// stored payload (a real target/ERP write), so it mirrors the deliberate
// allowSaveOnlyRun opt-in used for Save-only runs in this view.
function requestReplay(deadLetterId: string): void {
  confirmReplayDeadLetterId.value = deadLetterId
}

function cancelReplay(): void {
  confirmReplayDeadLetterId.value = ''
}

async function replayDeadLetter(deadLetter: IntegrationDeadLetter): Promise<void> {
  if (!isDeadLetterReplayable(deadLetter)) {
    setStatus('仅可重放 open 状态的 dead letter', 'error')
    return
  }
  replayingDeadLetterId.value = deadLetter.id
  try {
    const result = await replayIntegrationDeadLetter(deadLetter.id, {
      ...currentScope(),
      mode: pipelineRunMode.value,
    })
    // Verdict is the ERP write outcome (rowsFailed) alone. A write that
    // SUCCEEDED but whose markReplayed bookkeeping failed comes back with the
    // letter still 'open' + a warning (pipeline-runner.cjs:732-756); that is
    // still a success — prompting a retry there would risk a duplicate write.
    const rowsFailed = Number(result.replay?.metrics?.rowsFailed ?? 0)
    if (rowsFailed > 0) {
      setStatus(`Replay 未完全成功：dead letter ${deadLetter.id} 仍未解决`, 'error')
    } else {
      const warning = result.warning?.message ? `（${result.warning.message}）` : ''
      setStatus(`Replay 成功：dead letter ${deadLetter.id} 已重放${warning}`, 'success')
    }
  } catch (error) {
    // Replay against a K3 target is refused with K3_WISE_REPLAY_DISABLED — a PipelineRunnerError, so the
    // code rides in details.code and only reaches here because parseIntegrationResponse now reads it.
    setStatus(integrationFailureMessage(error), 'error')
  } finally {
    replayingDeadLetterId.value = ''
    confirmReplayDeadLetterId.value = ''
    await refreshPipelineObservation(true)
  }
}

async function savePipeline(): Promise<void> {
  savingPipeline.value = true
  try {
    const pipeline = await upsertIntegrationPipeline(buildPipelinePayload())
    savedPipelineId.value = pipeline.id
    pipelineName.value = pipeline.name
    pipelineResultText.value = JSON.stringify({ action: 'save-pipeline', pipeline }, null, 2)
    setStatus(`Pipeline 已保存：${pipeline.id}`, 'success')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    savingPipeline.value = false
  }
}

// G10: render a REGISTERED error code as its humanized label (+ hint) instead of the backend's English
// prose.
//
// The three write-fence refusals are the reason this exists: they arrive as
// "K3 external write-back is permanently disabled; no flag, policy or approval can enable it", which is
// accurate, English, and reads to an operator like an outage they should escalate. The label says the
// same thing in the product's own voice and names the remedy.
//
// Exact-key lookup only (integrationErrorCodeMessageOr -> integrationErrorCodeLabel own-key access), so
// an UNREGISTERED code falls through to the pre-existing message text rather than to a guessed label —
// narrowing what is shown, never inventing it. The K3 preset page calls the same shared helper.
function integrationFailureMessage(error: unknown): string {
  return integrationErrorCodeMessageOr(
    integrationApiErrorCode(error),
    error instanceof Error ? error.message : String(error),
    locale.value,
  )
}

async function executePipeline(dryRun: boolean): Promise<void> {
  const pipelineId = savedPipelineId.value.trim()
  if (!pipelineId) {
    setStatus('请先保存 Pipeline，或粘贴已有 Pipeline ID', 'error')
    return
  }
  if (!dryRun && !allowSaveOnlyRun.value) {
    setStatus('Save-only 推送前必须显式勾选允许本次推送', 'error')
    return
  }
  runningPipeline.value = dryRun ? 'dry-run' : 'run'
  try {
    const payload = {
      ...currentScope(),
      mode: pipelineRunMode.value,
      sampleLimit: parseOptionalPositiveInteger(pipelineSampleLimit.value),
    }
    const result = await runIntegrationPipeline(pipelineId, payload, dryRun)
    if (dryRun) {
      lastDryRunResult.value = result
    } else {
      lastDryRunResult.value = null
    }
    pipelineResultText.value = JSON.stringify({
      action: dryRun ? 'dry-run' : 'save-only-run',
      pipelineId,
      payload,
      result,
    }, null, 2)
    await refreshPipelineObservation(true)
    const dryRunStatus = isDryRunEmptyPreview(result)
      ? 'Dry-run 成功，但本次没有可处理记录'
      : 'Dry-run 已提交'
    setStatus(dryRun ? dryRunStatus : 'Save-only 推送已提交', 'success')
  } catch (error) {
    setStatus(integrationFailureMessage(error), 'error')
  } finally {
    runningPipeline.value = ''
  }
}

function resetExternalWriteReview(): void {
  externalWriteDryRunResult.value = null
  externalWriteApplyResult.value = null
  externalWriteAcceptReview.value = false
  externalWriteAcceptCleanup.value = false
}

function externalWriteRequestSignature(pipelineId = savedPipelineId.value.trim()): string {
  const resolvedScope = currentScope()
  return JSON.stringify({
    pipelineId,
    tenantId: resolvedScope.tenantId,
    workspaceId: resolvedScope.workspaceId,
  })
}

async function dryRunExternalWrite(): Promise<void> {
  const pipelineId = savedPipelineId.value.trim()
  if (!pipelineId) {
    setStatus('请先保存 Pipeline，或粘贴已有 Pipeline ID', 'error')
    return
  }
  const requestSignature = externalWriteRequestSignature(pipelineId)
  runningExternalWrite.value = 'dry-run'
  externalWriteDryRunResult.value = null
  externalWriteApplyResult.value = null
  externalWriteAcceptReview.value = false
  externalWriteAcceptCleanup.value = false
  try {
    const payload = currentScope()
    const result = await dryRunIntegrationExternalWrite(pipelineId, payload)
    if (externalWriteRequestSignature() !== requestSignature) {
      setStatus('外部写 dry-run 结果已丢弃：Pipeline ID 或 scope 已变化。', 'idle')
      return
    }
    externalWriteDryRunResult.value = result
    pipelineResultText.value = JSON.stringify({
      action: 'external-write-dry-run',
      pipelineId,
      payload,
      result: {
        status: result.status || 'unknown',
        canApply: result.canApply === true,
        dryRunTokenPresent: Boolean(result.dryRunToken),
        revisionPresent: Boolean(result.revision),
        counts: result.counts || {},
      },
    }, null, 2)
    setStatus(result.canApply === true ? '外部写 dry-run 完成，可复核后 apply' : '外部写 dry-run 完成，但 apply 被阻塞', result.canApply === true ? 'success' : 'error')
  } catch (error) {
    setStatus(integrationFailureMessage(error), 'error')
  } finally {
    runningExternalWrite.value = ''
  }
}

async function applyExternalWrite(): Promise<void> {
  const pipelineId = savedPipelineId.value.trim()
  if (!pipelineId) {
    setStatus('请先保存 Pipeline，或粘贴已有 Pipeline ID', 'error')
    return
  }
  if (!auth.hasPermission('integration:write')) {
    setStatus('当前用户只有 dry-run 读取权限，不能执行外部写 apply。', 'error')
    return
  }
  const dryRunToken = externalWriteDryRunToken.value
  if (!dryRunToken) {
    setStatus('请先执行外部写 dry-run；apply 必须使用服务端返回的一次性 dry-run token。', 'error')
    return
  }
  if (!externalWriteAcceptReview.value) {
    setStatus('Apply 前必须确认已复核 dry-run counts / status / error token。', 'error')
    return
  }
  if (externalWriteCleanupRequired.value && !externalWriteAcceptCleanup.value) {
    setStatus('测试快车道 Apply 前必须确认 K3 管理员原生清理责任已就绪。', 'error')
    return
  }
  const requestSignature = externalWriteRequestSignature(pipelineId)
  runningExternalWrite.value = 'apply'
  externalWriteApplyResult.value = null
  try {
    const payload = {
      ...currentScope(),
      confirm: { dryRunToken },
    }
    const result = await applyIntegrationExternalWrite(pipelineId, payload)
    if (externalWriteRequestSignature() !== requestSignature) {
      setStatus('外部写 apply 结果未挂到当前视图：Pipeline ID 或 scope 已变化，请刷新运行记录确认。', 'idle')
      return
    }
    externalWriteApplyResult.value = result
    externalWriteDryRunResult.value = null
    externalWriteAcceptReview.value = false
    externalWriteAcceptCleanup.value = false
    pipelineResultText.value = JSON.stringify({
      action: 'external-write-apply',
      pipelineId,
      payload: {
        tenantId: payload.tenantId,
        workspaceId: payload.workspaceId,
        confirm: { dryRunTokenPresent: true },
      },
      result: {
        status: result.status || 'unknown',
        dryRunRevision: result.dryRunRevision,
        counts: result.counts || {},
        deadLetters: valuesFreeDeadLetterSummary(result.deadLetters),
        run: result.run ? {
          id: result.run.id,
          status: result.run.status,
          provenanceEventsPersisted: result.run.provenanceEventsPersisted,
        } : undefined,
      },
    }, null, 2)
    await refreshPipelineObservation(true)
    setStatus(`外部写 apply 完成：${result.status || 'unknown'}`, result.status === 'failed' ? 'error' : 'success')
  } catch (error) {
    setStatus(integrationFailureMessage(error), 'error')
  } finally {
    runningExternalWrite.value = ''
  }
}

function resetTableActionReview(): void {
  tableActionDryRunResult.value = null
  tableActionApplyResult.value = null
  tableActionAcceptManualConfirmHold.value = false
  tableActionAcceptDuplicateResolution.value = false
  tableActionDuplicatePolicyDrafts.value = {}
  tableActionDuplicateRunPolicies.value = {}
  tableActionConflictPolicySaving.value = ''
  tableActionConflictPolicyDirty.value = false
}

function buildTableActionParameters(): Record<string, unknown> {
  const projectNo = tableActionProjectNo.value.trim()
  if (!projectNo) throw new Error('请填写项目号 projectNo')
  return { projectNo }
}

function selectedDuplicatePolicy(group: DuplicateExpandedGroupView): string {
  return tableActionDuplicatePolicyDrafts.value[group.fingerprint] || group.currentPolicy || 'hold'
}

function onDuplicatePolicyDraftChange(fingerprint: string, event: Event): void {
  const target = event.target instanceof HTMLSelectElement ? event.target : null
  if (!target) return
  tableActionDuplicatePolicyDrafts.value = {
    ...tableActionDuplicatePolicyDrafts.value,
    [fingerprint]: target.value,
  }
}

function syncDuplicatePolicyDraftsFromResult(result: IntegrationTableActionDryRunResult): void {
  const plan = isRecord(result.evidence?.plan) ? result.evidence.plan : null
  const review = plan && isRecord(plan.conflictPolicyReview) ? plan.conflictPolicyReview : null
  const selections = Array.isArray(review?.selectedPolicies) ? review.selectedPolicies.filter(isRecord) : []
  const next: Record<string, string> = {}
  for (const row of selections) {
    if (typeof row.fingerprint === 'string' && typeof row.policy === 'string') {
      next[row.fingerprint] = row.policy
    }
  }
  tableActionDuplicatePolicyDrafts.value = next
}

function buildConflictPolicyReviewPayload() {
  const policies = Object.entries(tableActionDuplicateRunPolicies.value)
    .filter(([fingerprint, policy]) => fingerprint && policy)
    .map(([fingerprint, policy]) => ({ fingerprint, policy }))
  if (policies.length === 0) return undefined
  return {
    conflictType: 'duplicate_expanded_key' as const,
    scope: 'run_only' as const,
    policies,
  }
}

function setDuplicateRunOnlyPolicy(group: DuplicateExpandedGroupView): void {
  const policy = selectedDuplicatePolicy(group)
  tableActionDuplicateRunPolicies.value = {
    ...tableActionDuplicateRunPolicies.value,
    [group.fingerprint]: policy,
  }
  tableActionConflictPolicyDirty.value = true
  tableActionApplyResult.value = null
  setStatus(`已选择 ${group.fingerprint} = ${policy}（只此次有效）；请重新 dry-run 让选择进入 evidence，重复行仍保持不写。`, 'success')
}

async function saveDuplicateTableScopePolicy(group: DuplicateExpandedGroupView): Promise<void> {
  const action = selectedTableAction.value
  if (!action?.configured) return
  if (!auth.hasPermission('integration:admin')) {
    setStatus('只有管理员可以保存本表重复行策略。', 'error')
    return
  }
  const policy = selectedDuplicatePolicy(group)
  tableActionConflictPolicySaving.value = group.fingerprint
  try {
    const result = await saveIntegrationTableActionConflictPolicies(action.actionId, {
      ...currentScope(),
      conflictType: 'duplicate_expanded_key',
      scope: 'table_scope',
      policies: [{ fingerprint: group.fingerprint, policy }],
    })
    tableActionTableScopePolicies.value = result
    tableActionConflictPolicyDirty.value = true
    tableActionApplyResult.value = null
    setStatus(`已保存本表策略 ${group.fingerprint} = ${policy}；请重新 dry-run 让本表策略进入 evidence。`, 'success')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    tableActionConflictPolicySaving.value = ''
  }
}

async function revokeDuplicateTableScopePolicy(group: DuplicateExpandedGroupView): Promise<void> {
  const action = selectedTableAction.value
  if (!action?.configured) return
  if (!auth.hasPermission('integration:admin')) {
    setStatus('只有管理员可以撤销本表重复行策略。', 'error')
    return
  }
  tableActionConflictPolicySaving.value = group.fingerprint
  try {
    const result = await deleteIntegrationTableActionConflictPolicies(action.actionId, {
      ...currentScope(),
      conflictType: 'duplicate_expanded_key',
      fingerprints: [group.fingerprint],
    })
    tableActionTableScopePolicies.value = result
    tableActionConflictPolicyDirty.value = true
    tableActionApplyResult.value = null
    setStatus(`已撤销本表策略 ${group.fingerprint}；默认回到 hold。请重新 dry-run 复核。`, 'success')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    tableActionConflictPolicySaving.value = ''
  }
}

function buildStockPreparationOptionSyncPayload(): Record<string, unknown> {
  const text = stockPreparationOptionSyncText.value.trim()
  if (!text) throw new Error('请填写 optionSets JSON')
  const parsed = JSON.parse(text) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('optionSets JSON 必须是对象')
  }
  const record = parsed as Record<string, unknown>
  if ('optionSets' in record || 'optionSources' in record || 'configInfo' in record) return record
  return { optionSets: record }
}

// FOS-3: detect option entries that carry action bindings. This is a SUPERSET of the
// generic route's reject condition (http-routes.cjs: per-option `actionBindings`/`actions`
// arrays), using key-presence so nothing the generic route would 422 ever reaches it —
// such payloads are routed to the stock-prep compatibility path instead. Scans the
// NORMALIZED optionSets map's option arrays (top-level keys are field/source ids).
function payloadCarriesActionBindings(payload: Record<string, unknown>): boolean {
  const optionSets = payload.optionSets
  if (!optionSets || typeof optionSets !== 'object' || Array.isArray(optionSets)) return false
  for (const rawOptions of Object.values(optionSets as Record<string, unknown>)) {
    if (!Array.isArray(rawOptions)) continue
    if (rawOptions.some((option) =>
      Boolean(option) && typeof option === 'object' && !Array.isArray(option)
      && ('actionBindings' in (option as Record<string, unknown>) || 'actions' in (option as Record<string, unknown>)))) {
      return true
    }
  }
  return false
}

function stockPreparationTargetScope() {
  return {
    ...currentScope(),
    baseId: stockPreparationTargetBaseId.value.trim() || null,
  }
}

function stockPreparationTargetSignature(scope = stockPreparationTargetScope()): string {
  return JSON.stringify(scope)
}

function isCurrentStockPreparationTargetRequest(requestId: number, signature: string): boolean {
  return requestId === stockPreparationTargetRequestId && stockPreparationTargetSignature() === signature
}

async function checkStockPreparationTargetReadiness(): Promise<void> {
  if (!auth.hasPermission('integration:admin')) {
    setStatus('只有管理员可以检查标准备料表 readiness。', 'error')
    return
  }
  const scope = stockPreparationTargetScope()
  const signature = stockPreparationTargetSignature(scope)
  const requestId = ++stockPreparationTargetRequestId
  stockPreparationTargetRunning.value = 'readiness'
  stockPreparationTargetResult.value = null
  try {
    // Readiness inspects the already-bound canonical target; the server only consumes baseId on
    // ensure (create/bind). Send the plain scope so the request mirrors what the server evaluates
    // (the service no longer accepts or serializes baseId). The baseId input is disabled while a
    // request runs; the staleness signature keeping baseId is the belt behind that — a programmatic
    // in-flight change still conservatively drops the result.
    const result = await getIntegrationStockPreparationTargetReadiness(currentScope())
    if (!isCurrentStockPreparationTargetRequest(requestId, signature)) return
    stockPreparationTargetResult.value = result
    setStatus(result.ready ? '标准备料表 readiness 已满足。' : '标准备料表尚未 ready；请查看 missing fields。', result.ready ? 'success' : 'idle')
  } catch (error) {
    if (!isCurrentStockPreparationTargetRequest(requestId, signature)) return
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    if (requestId === stockPreparationTargetRequestId) stockPreparationTargetRunning.value = ''
  }
}

async function ensureStockPreparationTarget(): Promise<void> {
  if (!auth.hasPermission('integration:admin')) {
    setStatus('只有管理员可以创建或绑定标准备料表。', 'error')
    return
  }
  const scope = stockPreparationTargetScope()
  const signature = stockPreparationTargetSignature(scope)
  const requestId = ++stockPreparationTargetRequestId
  stockPreparationTargetRunning.value = 'ensure'
  stockPreparationTargetResult.value = null
  try {
    const result = await ensureIntegrationStockPreparationTarget(scope)
    if (!isCurrentStockPreparationTargetRequest(requestId, signature)) return
    stockPreparationTargetResult.value = result
    setStatus(result.ready ? '标准备料表已创建或绑定。' : '标准备料表未 ready；请查看 readiness evidence。', result.ready ? 'success' : 'idle')
  } catch (error) {
    if (!isCurrentStockPreparationTargetRequest(requestId, signature)) return
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    if (requestId === stockPreparationTargetRequestId) stockPreparationTargetRunning.value = ''
  }
}

async function syncFieldOptions(): Promise<void> {
  if (!auth.hasPermission('integration:admin')) {
    setStatus('只有管理员可以同步字段选项。', 'error')
    return
  }
  syncingStockPreparationOptions.value = true
  stockPreparationOptionSyncResult.value = null
  fieldOptionSyncPathNote.value = ''
  try {
    const payload = buildStockPreparationOptionSyncPayload()
    // Route to the legacy stock-preparation route when the payload carries action bindings OR
    // uses the legacy alias keys (optionSources/configInfo). The generic route's request allowlist
    // accepts only a pure { optionSets } shape, so those alias payloads — which the stock-prep route
    // still supports — must not reach the generic route (it would 400 and break existing usage).
    const usesLegacyAliases = 'optionSources' in payload || 'configInfo' in payload
    if (payloadCarriesActionBindings(payload) || usesLegacyAliases) {
      // action bindings / legacy aliases → existing stock-preparation route (options + predefined
      // actions preserved unchanged). Body kept byte-identical to the legacy capability.
      const result = await syncIntegrationStockPreparationOptions({
        ...currentScope(),
        ...payload,
      })
      stockPreparationOptionSyncResult.value = result
      fieldOptionSyncPathNote.value = 'action bindings → stock-preparation compatibility path（动作绑定/兼容字段走备料兼容路径）'
      const fieldCount = Number(result.target?.fieldCount || 0)
      setStatus(`字段选项同步完成（备料兼容路径）：${fieldCount} 个字段已更新。`, 'success')
      return
    }
    // pure options → generic preset-driven field-option-sync route.
    const projectId = typeof payload.projectId === 'string' ? payload.projectId : undefined
    const result = await syncIntegrationFieldOptions(fieldOptionSyncPresetId.value, {
      ...currentScope(),
      optionSets: payload.optionSets as Record<string, unknown> | undefined,
      ...(projectId ? { projectId } : {}),
    })
    stockPreparationOptionSyncResult.value = result
    fieldOptionSyncPathNote.value = `generic field-option-sync → ${fieldOptionSyncPresetId.value}（通用字段选项路径）`
    const fieldCount = Number(result.target?.fieldCount || 0)
    setStatus(`字段选项同步完成：${fieldCount} 个字段已更新。`, 'success')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    syncingStockPreparationOptions.value = false
  }
}

async function dryRunTableAction(): Promise<void> {
  const action = selectedTableAction.value
  if (!action?.configured) {
    setStatus('表动作尚未由管理员配置，不能 dry-run。', 'error')
    return
  }
  runningTableAction.value = 'dry-run'
  tableActionDryRunResult.value = null
  tableActionApplyResult.value = null
  tableActionAcceptManualConfirmHold.value = false
  tableActionAcceptDuplicateResolution.value = false
  try {
    const result = await dryRunIntegrationTableAction(action.actionId, {
      ...currentScope(),
      parameters: buildTableActionParameters(),
      conflictPolicyReview: buildConflictPolicyReviewPayload(),
    })
    tableActionDryRunResult.value = result
    tableActionDuplicateRunPolicies.value = {}
    tableActionConflictPolicyDirty.value = false
    syncDuplicatePolicyDraftsFromResult(result)
    const manualCount = Number(result.counts?.manual_confirm || 0)
    const planEvidence = isRecord(result.evidence?.plan) ? result.evidence.plan : null
    const duplicateDiagnostics = planEvidence && isRecord(planEvidence.duplicateExpandedKeyDiagnostics)
      ? planEvidence.duplicateExpandedKeyDiagnostics
      : null
    const duplicateGroupCount = duplicateDiagnostics ? Number(duplicateDiagnostics.groupCount || 0) : 0
    const resolution = planEvidence && isRecord(planEvidence.duplicateExpandedKeyResolution)
      ? planEvidence.duplicateExpandedKeyResolution
      : null
    const resolvedDuplicateGroups = Number(resolution?.resolvedGroupCount || 0)
    const heldDuplicateGroups = Number(resolution?.heldGroupCount || 0)
    const message = isLargeBomBoundedTableActionResult(result)
      ? '表动作 dry-run 返回大 BOM 有界预览；Apply 已阻塞，请走完整展开/后台通道。'
      : resolvedDuplicateGroups > 0
      ? `表动作 dry-run 完成：${resolvedDuplicateGroups} 个重复分组已按策略解决，${heldDuplicateGroups} 个仍 hold；请复核后确认 apply。`
      : duplicateGroupCount > 0
      ? `表动作 dry-run 完成：${duplicateGroupCount} 个重复分组需要 review；重复行保持不写。`
      : manualCount > 0
      ? `表动作 dry-run 完成：${manualCount} 行需要人工确认，apply 会保持这些行不写。`
      : '表动作 dry-run 完成，可进入 apply 确认。'
    setStatus(message, result.canApply ? 'success' : 'error')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    runningTableAction.value = ''
  }
}

async function applyTableAction(): Promise<void> {
  const action = selectedTableAction.value
  if (!action?.configured) {
    setStatus('表动作尚未由管理员配置，不能 apply。', 'error')
    return
  }
  if (!auth.hasPermission('integration:write')) {
    setStatus(`当前用户只有 dry-run 读取权限，不能 ${tableActionApplyCommandLabel.value}。`, 'error')
    return
  }
  if (!tableActionDryRunToken.value) {
    setStatus('请先执行 dry-run；apply 必须使用服务端返回的一次性 dry-run token。', 'error')
    return
  }
  runningTableAction.value = 'apply'
  tableActionApplyResult.value = null
  try {
    const result = await applyIntegrationTableAction(action.actionId, {
      ...currentScope(),
      parameters: buildTableActionParameters(),
      confirm: {
        dryRunToken: tableActionDryRunToken.value,
        acceptManualConfirmHold: tableActionAcceptManualConfirmHold.value === true,
        acceptDuplicateResolution: tableActionAcceptDuplicateResolution.value === true,
      },
    })
    tableActionApplyResult.value = result
    tableActionDryRunResult.value = null
    tableActionAcceptManualConfirmHold.value = false
    tableActionAcceptDuplicateResolution.value = false
    setStatus(`表动作 apply 完成：${result.status}`, result.status === 'failed' ? 'error' : 'success')
  } catch (error) {
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  } finally {
    runningTableAction.value = ''
  }
}

const PROVENANCE_SOURCE_LABELS: Record<string, string> = {
  staging: '暂存源',
  template: '模板',
  constant: '常量',
  reference_table: '引用表',
}
function provenanceSourceLabel(source: string): string {
  return PROVENANCE_SOURCE_LABELS[source] || source
}

// DF-T2c: derive a draft via the READ-ONLY route, then drive the authoring UI with it. The pasted
// payloadTemplate is RAW/operator-local; the route (DF-T2a) fails closed on redaction markers /
// secrets / outer {Data:…} envelopes, surfaced here as deriveError. No write, no K3 call.
async function deriveTemplateDraft(): Promise<void> {
  deriveError.value = ''
  const raw = payloadTemplateText.value.trim()
  if (!raw) {
    deriveError.value = '请先填写目标模板 JSON'
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    deriveError.value = '目标模板 JSON 解析失败'
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    deriveError.value = '目标模板 JSON 必须是一个对象'
    return
  }
  derivingDraft.value = true
  try {
    const draft = await deriveIntegrationTemplate(parsed as Record<string, unknown>)
    authoredFieldRules.value = Array.isArray(draft.fieldRules) ? draft.fieldRules : []
    authoredGatedFields.value = Array.isArray(draft.gatedFields) ? draft.gatedFields : []
  } catch (error) {
    deriveError.value = error instanceof Error ? error.message : String(error)
    authoredFieldRules.value = []
    authoredGatedFields.value = []
  } finally {
    derivingDraft.value = false
  }
}

// DF-T3b dual-binding picker: bind a domain's mapping sheet (staging system + object). Stored per-domain;
// previewPayload assembles referenceMappingSources from the currently-authored domains.
function onRefMappingSystemChange(domain: string, systemId: string): void {
  const current = referenceMappingBindings.value[domain] || { systemId: '', object: '' }
  referenceMappingBindings.value = { ...referenceMappingBindings.value, [domain]: { ...current, systemId } }
}

function onRefMappingObjectChange(domain: string, object: string): void {
  const current = referenceMappingBindings.value[domain] || { systemId: '', object: '' }
  referenceMappingBindings.value = { ...referenceMappingBindings.value, [domain]: { ...current, object } }
}

async function previewPayload(): Promise<void> {
  try {
    const sourceRecord = JSON.parse(sampleRecordText.value) as Record<string, unknown>
    const template = selectedTemplateMeta()
    const fieldMappings = buildMappings()
    const request: IntegrationTemplatePreviewRequest = {
      sourceRecord,
      fieldMappings,
      template: {
        id: typeof template.id === 'string' ? template.id : targetObjectName.value,
        version: typeof template.version === 'string' ? template.version : undefined,
        documentType: typeof template.documentType === 'string' ? template.documentType : targetObjectName.value,
        bodyKey: typeof template.bodyKey === 'string' ? template.bodyKey : 'Data',
        endpointPath: typeof template.endpointPath === 'string' ? template.endpointPath : undefined,
        schema: targetSchema.value.fields,
      },
    }
    // DF-T1.5 reachability wire: an optional payloadTemplate JSON switches the request to the DF-T1
    // no-write preview (payloadTemplate + derived fieldRules); empty keeps the request byte-compatible
    // with the legacy preview; invalid JSON throws here → error path, no backend call.
    const payloadTemplateRaw = payloadTemplateText.value.trim()
    if (payloadTemplateRaw) {
      const parsed = JSON.parse(payloadTemplateRaw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('目标模板 JSON 必须是一个对象')
      }
      request.payloadTemplate = parsed as Record<string, unknown>
      // DF-T2c: send the AUTHORED rules (derived via the read-only route + edited in the authoring
      // UI) when present; else fall back to the legacy mapping-derived rules (byte-compatible w/ #1970).
      request.fieldRules = authoredFieldRules.value.length > 0
        ? authoredFieldRules.value
        : deriveFieldRulesFromMappings(fieldMappings)
      // DF-T3b dual-binding picker: build referenceMappingSources from the per-domain picker bindings,
      // for ONLY the domains currently authored as from_reference_table (stale bindings for removed
      // domains are dropped; incomplete bindings — missing system or object — are skipped). The route
      // live-bulk-reads each. The SECOND binding (sourceCode column) rides on the from_reference_table
      // rules' sourceField, already in request.fieldRules above.
      const referenceMappingSources: IntegrationReferenceMappingSource[] = []
      for (const domain of referenceMappingDomains.value) {
        const binding = referenceMappingBindings.value[domain]
        if (binding && binding.systemId && binding.object) {
          referenceMappingSources.push({ domain, systemId: binding.systemId, object: binding.object })
        }
      }
      if (referenceMappingSources.length > 0) request.referenceMappingSources = referenceMappingSources
    }
    const result = await previewIntegrationTemplate(request)
    previewText.value = JSON.stringify(result, null, 2)
    previewProvenance.value = summarizeFieldProvenance(result.targetPayloadPreview)
    setStatus(result.valid ? 'Payload 预览通过' : `Payload 预览发现 ${result.errors.length} 个问题`, result.valid ? 'success' : 'error')
  } catch (error) {
    previewText.value = '预览失败'
    previewProvenance.value = null
    setStatus(error instanceof Error ? error.message : String(error), 'error')
  }
}

onMounted(() => {
  // F01 — landing compensation. The first pass (the other onMounted, above) runs on the mount
  // tick, when the section a deep link names is still rendering content this read has not
  // delivered yet, so its offset can move under the scroll. Re-apply ONCE after the read settles.
  // `.finally` because a failed bootstrap still changes the page's height; refreshBootstrap
  // handles its own errors and never rejects, so nothing is swallowed here.
  //
  // Deliberately NOT a scroll state machine: applyWorkbenchLanding is a no-op unless the route
  // actually names a landing, so an ordinary visit to /integrations/workbench never scrolls, and
  // a deep link scrolls to the same target twice rather than to two different places.
  void refreshBootstrap().finally(() => { void nextTick(applyWorkbenchLanding) })
})

watch(showAdvancedConnectors, () => {
  normalizeSystemSelections()
})

watch(sourceSystemId, () => {
  void refreshPlmCapabilitiesForSystem(selectedSourceSystem.value)
})

watch(savedPipelineId, () => {
  resetExternalWriteReview()
})

watch(() => [scope.tenantId, scope.workspaceId], () => {
  resetExternalWriteReview()
})

watch(tableActionProjectNo, () => {
  resetTableActionReview()
})

watch(selectedTableActionId, (actionId) => {
  resetTableActionReview()
  tableActionTableScopePolicies.value = null
  if (actionId) void refreshTableActionConflictPolicies(actionId)
})
</script>

<style scoped>
.integration-workbench__provenance {
  margin-top: 12px;
}
.integration-workbench__provenance-title {
  font-size: 14px;
  margin: 0 0 6px;
}
.integration-workbench__provenance-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0 0 8px;
}
.integration-workbench__provenance-list {
  list-style: none;
  padding: 0;
  margin: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.integration-workbench__provenance-list li {
  display: flex;
  align-items: center;
  gap: 8px;
}
.integration-workbench__provenance-badge {
  display: inline-block;
  padding: 1px 8px;
  border-radius: 10px;
  font-size: 12px;
  background: var(--el-color-primary-light-9);
  color: var(--el-color-primary-dark-2);
}

.integration-workbench__table-action {
  margin: 16px 0;
  padding: 14px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.integration-workbench__table-action h3 {
  margin: 0 0 4px;
  font-size: 16px;
}

.integration-workbench__table-action p {
  margin: 0;
}

.integration-workbench__capability-entry {
  display: grid;
  gap: 6px;
  padding: 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.integration-workbench__capability-entry > div {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.integration-workbench__capability-entry strong {
  color: var(--ms-text-1);
}

.integration-workbench__capability-entry p,
.integration-workbench__capability-entry small {
  margin: 0;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.45;
}

.integration-workbench__table-action-review {
  margin-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.integration-workbench__bounded-preview {
  display: grid;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--el-color-warning-light-7);
  border-radius: 6px;
  background: var(--el-color-warning-light-9);
}

.integration-workbench__bounded-preview > div:first-child {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.integration-workbench__bounded-preview strong {
  color: var(--el-color-warning-dark-2);
}

.integration-workbench__mini-list {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.integration-workbench__mini-list li {
  padding: 8px;
  border: 1px solid var(--el-color-warning-light-7);
  border-radius: 6px;
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

/* IU-2a: outer container box model (max-width/margin/padding) now lives on PageShell
   (width="wide"); this class stays as the descendant-selector scope for h2/input/select/
   textarea/code/pre/panel rules below. */
.integration-workbench {
  color: var(--ms-text-1);
}

.integration-workbench__panel-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

/* IU-6c: header help-center link — new wrapper styling only, tokens per UF-1. */
.integration-workbench__header-links {
  display: flex;
  align-items: center;
  gap: var(--ms-space-2);
  flex-wrap: wrap;
}

/* IU-2a: rail + sections layout — the workbench body now splits into a sticky left rail
   (IntegrationWorkbenchRail.vue) and the scrollable section stack. */
.integration-workbench__body {
  display: flex;
  align-items: flex-start;
  gap: var(--ms-space-5);
}

.integration-workbench__sections {
  flex: 1;
  min-width: 0;
}

@media (max-width: 960px) {
  .integration-workbench__body {
    flex-direction: column;
  }
}

.integration-workbench__flow {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  margin-bottom: 16px;
}

.integration-workbench__flow-step,
.integration-workbench__dataset-card,
.integration-workbench__staging-card {
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-card);
}

.integration-workbench__flow-step {
  display: grid;
  gap: 4px;
  padding: 12px;
}

.integration-workbench__flow-step strong {
  color: var(--ms-text-1);
  font-size: 13px;
}

.integration-workbench__flow-step span {
  color: var(--ms-text-2);
  font-size: 12px;
  line-height: 1.4;
}

.integration-workbench__quick-flow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin: -4px 0 16px;
  padding: 10px 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.45;
}

.integration-workbench__quick-flow strong {
  color: var(--ms-text-1);
}

.integration-workbench__quick-flow span {
  overflow-wrap: anywhere;
}

.integration-workbench__eyebrow {
  margin: 0 0 6px;
  color: var(--ms-text-2);
  font-size: 13px;
  font-weight: 700;
  text-transform: uppercase;
}

.integration-workbench h2 {
  margin: 0;
  font-size: 17px;
}

.integration-workbench__panel p {
  margin: 8px 0 0;
  color: var(--ms-text-2);
  line-height: 1.5;
}

.integration-workbench__k3-link,
.integration-workbench__button,
.integration-workbench__icon-button {
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  cursor: pointer;
  font-weight: 700;
  text-decoration: none;
}

.integration-workbench__k3-link,
.integration-workbench__button {
  padding: 8px 12px;
}

.integration-workbench__icon-button {
  padding: 6px 8px;
}

.integration-workbench__button:hover,
.integration-workbench__icon-button:hover,
.integration-workbench__k3-link:hover {
  border-color: var(--ms-color-primary);
}

.integration-workbench__button:disabled,
.integration-workbench__icon-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.integration-workbench__button--danger {
  border-color: var(--el-color-danger-light-3);
  color: var(--el-color-danger);
}

.integration-workbench__status {
  margin-bottom: 14px;
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--el-color-primary-light-9);
  color: var(--ms-text-1);
}

.integration-workbench__status[data-kind="error"] {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
}

.integration-workbench__status[data-kind="success"] {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.integration-workbench__panel {
  margin-bottom: 16px;
  padding: 16px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-card);
}

.integration-workbench__adapter-list {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}

.integration-workbench__onboarding,
.integration-workbench__readiness {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-top: 14px;
  padding: 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.integration-workbench__onboarding strong,
.integration-workbench__readiness strong {
  color: var(--ms-text-1);
}

.integration-workbench__onboarding p,
.integration-workbench__readiness p {
  margin: 4px 0 0;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.5;
}

.integration-workbench__onboarding-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  justify-content: flex-end;
}

.integration-workbench__connection-manager {
  display: grid;
  gap: 12px;
  margin-top: 14px;
  padding: 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-card);
}

.integration-workbench__connection-manager strong {
  color: var(--ms-text-1);
}

.integration-workbench__connection-manager p {
  margin: 4px 0 0;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.5;
}

.integration-workbench__details {
  border-top: 1px solid var(--el-border-color-lighter);
  padding-top: 10px;
}

.integration-workbench__details summary {
  cursor: pointer;
  color: var(--ms-text-1);
  font-weight: 700;
}

.integration-workbench__inventory-toggle {
  display: flex;
  width: 100%;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 14px;
  padding: 10px 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-card);
  color: var(--ms-text-1);
  cursor: pointer;
  font: inherit;
  font-weight: 700;
  text-align: left;
}

.integration-workbench__inventory-toggle span {
  color: var(--ms-color-primary);
  font-size: 13px;
}

.integration-workbench__inventory {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-top: 10px;
}

.integration-workbench__inventory-list {
  display: grid;
  gap: 8px;
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}

.integration-workbench__inventory-list li {
  display: grid;
  gap: 4px;
  padding: 10px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--ms-bg-card);
}

.integration-workbench__inventory-list span,
.integration-workbench__inventory-list small {
  color: var(--ms-text-2);
  font-size: 12px;
  line-height: 1.4;
}

.integration-workbench__adapter {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border: 1px solid var(--ms-border-light);
  border-radius: 999px;
  color: var(--ms-text-1);
  font-size: 13px;
}

.integration-workbench__adapter small {
  color: var(--el-color-warning-dark-2);
  font-weight: 700;
}

.integration-workbench__advanced-toggle {
  display: flex;
  grid-template-columns: auto 1fr;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
}

.integration-workbench__advanced-toggle input {
  width: auto;
}

.integration-workbench__hint {
  margin-top: 10px;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.5;
}

.integration-workbench__hint--strong {
  padding: 10px 12px;
  border-radius: 6px;
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
}

.integration-workbench__connection-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.integration-workbench__badge {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 5px 8px;
  border-radius: 999px;
  background: var(--el-fill-color-light);
  color: var(--ms-text-2);
  font-size: 12px;
  font-weight: 700;
}

.integration-workbench__badge[data-status="active"] {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.integration-workbench__badge[data-status="error"] {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
}

.integration-workbench__badge[data-status="warning"] {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
}

.integration-workbench__badge[data-status="enabled"] {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.integration-workbench__badge[data-status="upgrade"] {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
}

.integration-workbench__badge[data-status="loading"] {
  background: var(--el-fill-color-light);
  color: var(--ms-text-2);
}

.integration-workbench__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
  margin-top: 16px;
}

.integration-workbench__grid--systems {
  align-items: start;
}

.integration-workbench__grid--compact {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
}

.integration-workbench__watermark-config {
  grid-column: 1 / -1;
  padding: 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.integration-workbench__dataset-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 12px;
  margin-top: 16px;
}

.integration-workbench__dataset-card {
  display: grid;
  gap: 10px;
  padding: 14px;
}

.integration-workbench__dataset-head {
  display: grid;
  gap: 4px;
}

.integration-workbench__dataset-kind {
  color: var(--ms-text-2);
  font-size: 12px;
  font-weight: 700;
}

.integration-workbench__dataset-card strong,
.integration-workbench__staging-card strong {
  color: var(--ms-text-1);
}

.integration-workbench__dataset-card p,
.integration-workbench__staging-card p {
  margin: 0;
  color: var(--ms-text-2);
  line-height: 1.5;
}

.integration-workbench__metric-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.integration-workbench__metric-row span,
.integration-workbench__staging-card small {
  display: inline-flex;
  color: var(--ms-text-2);
  font-size: 12px;
}

.integration-workbench__staging-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  margin-top: 14px;
}

.integration-workbench__staging-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: flex-start;
  gap: 12px;
  padding: 12px;
}

.integration-workbench__staging-note {
  grid-column: 1 / -1;
  display: block;
  color: var(--ms-text-2);
  line-height: 1.45;
}

.integration-workbench__staging-note--warning {
  color: var(--el-color-warning-dark-2);
}

.integration-workbench__system-column {
  display: grid;
  gap: 12px;
}

.integration-workbench label {
  display: grid;
  gap: 6px;
  color: var(--ms-text-1);
  font-size: 13px;
  font-weight: 700;
}

.integration-workbench input,
.integration-workbench select,
.integration-workbench textarea {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  padding: 8px 10px;
  color: var(--ms-text-1);
  font: inherit;
}

.integration-workbench textarea {
  min-height: 260px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
}

.integration-workbench__schema-list {
  min-height: 84px;
  margin: 0;
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--ms-bg-page);
  list-style: none;
}

.integration-workbench__schema-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 4px 0;
  color: var(--ms-text-2);
}

.integration-workbench code {
  color: var(--ms-color-primary);
  font-size: 12px;
}

.integration-workbench__schema-list strong {
  color: var(--el-color-danger);
  font-size: 12px;
}

.integration-workbench__mapping-table {
  width: 100%;
  margin-top: 14px;
  border-collapse: collapse;
}

.integration-workbench__mapping-list {
  display: grid;
  gap: 10px;
  margin-top: 14px;
}

.integration-workbench__mapping-card {
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-card);
}

.integration-workbench__mapping-card summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 12px;
  padding: 10px 12px;
  color: var(--ms-text-1);
  cursor: pointer;
  font-weight: 700;
}

.integration-workbench__mapping-card summary small {
  color: var(--ms-text-2);
  font-weight: 600;
}

.integration-workbench__mapping-editor {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(180px, 0.8fr) minmax(180px, 0.8fr) auto;
  gap: 10px;
  padding: 0 12px 12px;
  align-items: start;
}

.integration-workbench__mapping-table th,
.integration-workbench__mapping-table td {
  padding: 8px;
  border-bottom: 1px solid var(--el-border-color-lighter);
  text-align: left;
}

.integration-workbench__mapping-table th {
  color: var(--ms-text-2);
  font-size: 12px;
}

.integration-workbench__mapping-table input[type="checkbox"] {
  width: auto;
}

.integration-workbench__mapping-table textarea {
  min-height: 68px;
  margin-top: 6px;
}

.integration-workbench__mapping-editor textarea {
  min-height: 68px;
  margin-top: 6px;
}

.integration-workbench__mapping-check {
  display: flex;
  grid-template-columns: auto 1fr;
  align-items: center;
  gap: 6px;
}

.integration-workbench__mapping-rules {
  display: grid;
  grid-template-columns: repeat(2, minmax(72px, 1fr));
  gap: 6px;
  margin-top: 6px;
}

.integration-workbench__inline-check {
  display: flex;
  grid-template-columns: auto 1fr;
  align-items: center;
  gap: 8px;
  margin-top: 14px;
}

.integration-workbench__inline-check input {
  width: auto;
}

.integration-workbench__inline-action {
  width: max-content;
  border: 0;
  background: transparent;
  color: var(--ms-color-primary);
  cursor: pointer;
  font: inherit;
  font-weight: 700;
  padding: 0;
  text-align: left;
}

.integration-workbench__field-help {
  color: var(--ms-text-2);
  font-size: 12px;
  font-weight: 500;
  line-height: 1.45;
}

.integration-workbench__run-explainer {
  margin-top: 14px;
  padding: 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.integration-workbench__run-explainer strong {
  color: var(--ms-text-1);
}

.integration-workbench__run-explainer ul {
  display: grid;
  gap: 6px;
  margin: 8px 0 0;
  padding-left: 18px;
  color: var(--ms-text-2);
  line-height: 1.5;
}

.integration-workbench__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 14px;
}

.integration-workbench__actions--inline {
  justify-content: flex-end;
  margin-top: 0;
}

.integration-workbench__readiness {
  display: grid;
  grid-template-columns: minmax(220px, 0.4fr) minmax(0, 1fr);
}

.integration-workbench__readiness ul {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.integration-workbench__readiness li {
  display: grid;
  gap: 4px;
  padding: 8px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--ms-bg-card);
}

.integration-workbench__readiness li[data-ready="true"] {
  border-color: var(--el-color-success-light-7);
  background: var(--el-color-success-light-9);
}

.integration-workbench__readiness li > span {
  color: var(--el-color-warning-dark-2);
  font-size: 12px;
  font-weight: 700;
}

.integration-workbench__readiness li[data-ready="true"] > span {
  color: var(--el-color-success-dark-2);
}

.integration-workbench__readiness small {
  color: var(--ms-text-2);
  font-size: 12px;
  line-height: 1.4;
}

.integration-workbench__export {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(160px, 220px) auto;
  align-items: end;
  gap: 12px;
  margin-top: 14px;
  padding: 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 8px;
  background: var(--ms-bg-page);
}

.integration-workbench__export strong,
.integration-workbench__export p {
  margin: 0;
}

.integration-workbench__export p {
  margin-top: 4px;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.5;
}

.integration-workbench__observation {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
  margin-top: 14px;
}

.integration-workbench h3 {
  margin: 0 0 10px;
  font-size: 14px;
}

.integration-workbench__muted {
  margin: -4px 0 10px;
  color: var(--ms-text-2);
  font-size: 13px;
  line-height: 1.5;
}

.integration-workbench__empty {
  padding: 12px;
  border: 1px dashed var(--ms-border);
  border-radius: 6px;
  color: var(--ms-text-2);
}

.integration-workbench__empty--actionable {
  margin-top: 10px;
}

.integration-workbench__empty strong {
  color: var(--ms-text-1);
}

.integration-workbench__empty p {
  margin: 6px 0 0;
}

.integration-workbench__record-list {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.integration-workbench__record-list li {
  display: grid;
  gap: 4px;
  padding: 10px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--ms-bg-page);
}

.integration-workbench__record-list small {
  color: var(--ms-text-2);
}

.integration-workbench__run-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.integration-workbench__run-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12px;
  color: var(--ms-text-2);
}

.integration-workbench__run-metric--write {
  color: var(--el-color-success-dark-2);
  font-weight: 600;
}

.integration-workbench__run-metric--fail {
  color: var(--el-color-danger);
  font-weight: 600;
}

.integration-workbench__run-status {
  text-transform: uppercase;
  font-size: 11px;
  letter-spacing: 0.04em;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--el-color-primary-light-9);
  color: var(--ms-text-1);
}

.integration-workbench__run-status--succeeded {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.integration-workbench__run-status--partial {
  background: var(--el-color-warning-light-9);
  color: var(--el-color-warning-dark-2);
}

.integration-workbench__run-status--failed,
.integration-workbench__run-status--cancelled {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
}

.integration-workbench__run-error {
  margin: 0;
  font-size: 12px;
  color: var(--el-color-danger);
}

.integration-workbench__run-summaries {
  display: grid;
  gap: 4px;
}

/* Inline row-level results: override the global tall/dark `pre` so each
   expanded run stays compact within the record list. */
.integration-workbench__run-summaries pre {
  min-height: 0;
  max-height: 200px;
  margin: 4px 0 0;
}

.integration-workbench__dead-letter-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

/* DF-N2-3 read-only cross-run provenance timeline (per dead-letter row). */
.integration-workbench__dead-letter-provenance {
  margin-top: 6px;
  display: grid;
  gap: 4px;
}

.integration-workbench__provenance-timeline {
  display: grid;
  gap: 6px;
  padding: 6px 0 0;
}

.integration-workbench__provenance-event-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.integration-workbench__provenance-attrs {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--ms-text-2);
  word-break: break-word;
}

.integration-workbench__badge--retryable {
  background: var(--el-color-success-light-9);
  color: var(--el-color-success-dark-2);
}

.integration-workbench__button--ghost {
  background: transparent;
}

.integration-workbench__link-button {
  border: none;
  background: none;
  padding: 0;
  color: var(--ms-color-primary);
  cursor: pointer;
  font: inherit;
  text-decoration: underline;
}

.integration-workbench__link-button:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}

.integration-workbench__preview {
  display: grid;
  grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
  gap: 16px;
}

.integration-workbench pre {
  min-height: 260px;
  max-height: 420px;
  overflow: auto;
  margin: 12px 0 0;
  padding: 12px;
  border: 1px solid var(--ms-border-light);
  border-radius: 6px;
  background: var(--ms-text-1);
  color: var(--el-color-primary-light-9);
  font-size: 12px;
  line-height: 1.5;
}

@media (max-width: 900px) {
  .integration-workbench__panel-head,
  .integration-workbench__preview,
  .integration-workbench__observation,
  .integration-workbench__flow,
  .integration-workbench__dataset-grid,
  .integration-workbench__inventory,
  .integration-workbench__onboarding,
  .integration-workbench__readiness,
  .integration-workbench__readiness ul,
  .integration-workbench__staging-list,
  .integration-workbench__export,
  .integration-workbench__mapping-editor,
  .integration-workbench__grid {
    grid-template-columns: 1fr;
  }

  .integration-workbench__panel-head {
    display: grid;
  }

  .integration-workbench__onboarding,
  .integration-workbench__readiness {
    display: grid;
  }

  .integration-workbench__onboarding-actions {
    justify-content: flex-start;
  }
}
</style>
