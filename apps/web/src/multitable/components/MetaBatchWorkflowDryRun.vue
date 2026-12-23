<template>
  <MetaRecordApprovalSubmitDialog :visible="true" :sheet-id="sheetId" record-id="" :client="client"
    :title="tr(`配置试跑（${selection.length} 条记录）`, `Configuration rehearsal (${selection.length} records)`)"
    :preview-only="true" :preview-batch="preview" :load-template="loadTemplate"
    :initial-template-id="config.workflow?.templateId || undefined" :lock-template="!!config.workflow?.templateId"
    :managed-field-ids="config.workflow?.ownerFieldId ? ['batch_handler_users'] : []" @close="emit('close')">
    <template #preview-summary>
      <section v-if="result" class="batch-dry-run" data-testid="batch-dry-run-result" aria-live="polite">
        <p><strong>{{ tr(`${result.recordCount} 条记录，共 ${result.groups.length} 组`, `${result.recordCount} records in ${result.groups.length} groups`) }}</strong></p>
        <template v-if="result.handlerResultSteps">
          <h5 v-if="result.handlerResultSteps.length">{{ tr('各办理环节的结果列', 'Result columns by handler') }}</h5>
          <ul v-if="result.handlerResultSteps.length" data-testid="batch-dry-run-handlers">
            <li v-for="(step, index) in result.handlerResultSteps" :key="step.nodeKey">
              <strong>{{ step.nodeName || tr(`办理环节 ${index + 1}`, `Handler ${index + 1}`) }}</strong>
              <span v-if="step.independent"> · {{ tr('独立并行，个人结果仅保存在流程中', 'Independent parallel · Individual results stay in the workflow') }}</span>
              · {{ step.independent && !step.fields.length ? tr('逐条确认或跳过', 'Confirm or skip each record') : fieldLabels(step.fields) }}
            </li>
          </ul>
        </template>
        <p v-else>{{ tr('回写列：', 'Writeback columns: ') }}{{ fieldLabels(result.resultFields) }}</p>
        <article v-for="group in result.groups" :key="group.position" data-testid="batch-dry-run-group">
          <strong>{{ tr(`第 ${group.position + 1} 组 · ${group.recordIds.length} 条`, `Group ${group.position + 1} · ${group.recordIds.length} records`) }}</strong>
          <p>{{ result.groupFields.length ? result.groupFields.map((field, index) => `${field.name}：${valueLabel(group.values[index], field.type)}`).join(' · ') : tr('所选记录合为一批', 'All selected records in one batch') }}</p>
          <p v-if="group.error" role="alert">{{ group.error.message }}</p>
          <p v-else>{{ tr('已预览；正式下推时每组创建一个流程。', 'Previewed. A real push would create one workflow per group.') }}</p>
          <p v-if="group.preview && !group.preview.route.length">{{ tr('本组没有可展示的人工环节，请核对流程。', 'No human steps can be displayed for this group. Check the workflow.') }}</p>
        </article>
        <p>{{ tr('结果按当前记录、当前发起人和已启用流程计算。正式下推会再次校验，办理和回表仍受当时权限约束。', 'Results use the current records, requester and published workflow. A real push rechecks these inputs; handling and writeback remain subject to permissions.') }}</p>
      </section>
    </template>
  </MetaRecordApprovalSubmitDialog>
</template>
<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
import type { MultitableApiClient } from '../api/client'
import type { BatchPushForm, BatchResultConfig, BatchWorkflowDryRun } from '../api/batch-push'
import MetaRecordApprovalSubmitDialog from './MetaRecordApprovalSubmitDialog.vue'
const props = defineProps<{ sheetId: string; recordIds: string[]; config: BatchResultConfig; client: MultitableApiClient }>()
const emit = defineEmits<{ (event: 'close'): void }>()
const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en
const selection = [...props.recordIds]
const result = ref<BatchWorkflowDryRun | null>(null)
let disposed = false; let formGeneration = 0
let loadedForm: { templateId: string; definitionId: string } | null = null
async function loadTemplate(templateId: string) {
  const own = ++formGeneration
  loadedForm = null
  const response = await props.client.getBatchWorkflowForm(props.sheetId, templateId)
  if (!disposed && own === formGeneration) loadedForm = { templateId, definitionId: response.definitionId }
  return response.template
}
async function preview(request: BatchPushForm) {
  if (disposed) throw new Error(tr('配置已变化，请重新试跑', 'Configuration changed. Run the rehearsal again.'))
  result.value = null
  const form = loadedForm
  if (!form || form.templateId !== request.templateId) throw new Error(tr('请重新选择流程后试跑', 'Select the workflow again before rehearsing'))
  const data = await props.client.dryRunBatchWorkflow(props.sheetId, { ...request, recordIds: selection, configVersion: props.config.version, definitionId: form.definitionId })
  if (disposed || form !== loadedForm) throw new Error(tr('配置已变化，请重新试跑', 'Configuration changed. Run the rehearsal again.'))
  result.value = data
  ensureUserNamesResolved(data.groups.flatMap(group => data.groupFields.flatMap((field, index) => field.type === 'person' ? [group.values[index]].flat().filter((value): value is string => typeof value === 'string') : [])))
  return { truncated: data.groups.some(group => group.preview?.truncated), route: data.groups.flatMap(group => (group.preview?.route ?? []).map(node => ({ ...node,
    nodeKey: `${group.position}:${node.nodeKey}`, nodeLabel: `${tr(`第 ${group.position + 1} 组`, `Group ${group.position + 1}`)} · ${node.nodeLabel}`,
  }))) }
}
function fieldLabels(fields: BatchWorkflowDryRun['resultFields']): string {
  if (!fields.length) return tr('未配置逐条回写', 'No per-record writeback configured')
  return fields.map(field => `${field.name}${field.required ? tr('（每条必填）', ' (required per record)') : ''}`).join('、')
}
function valueLabel(value: unknown, type: string): string {
  if (value === null || value === undefined || value === '') return tr('未填写', 'Empty')
  if (Array.isArray(value)) return value.map(item => valueLabel(item, type)).join('、')
  if (type === 'person') return getResolvedUserName(String(value)) || tr('已选人员（姓名待核对）', 'Selected person (name unavailable)')
  return String(value)
}
watch(() => JSON.stringify([props.sheetId, props.recordIds, props.config]), () => emit('close'))
onBeforeUnmount(() => { disposed = true; ++formGeneration })
</script>
<style scoped>
.batch-dry-run { overflow-wrap: anywhere; }.batch-dry-run article { padding: 8px 0; border-top: 1px solid var(--ms-border, #dce2eb); }.batch-dry-run p { margin-block: 6px; }
</style>
