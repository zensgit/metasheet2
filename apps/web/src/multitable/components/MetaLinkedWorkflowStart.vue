<template>
  <MtButton data-testid="linked-workflow-start" variant="plain" :disabled="loading" @click="open">
    {{ loading ? tr('正在读取…', 'Loading…') : tr('发起流程', 'Start workflow') }}
  </MtButton>
  <span v-if="notice" role="status">{{ notice }}</span>
  <a v-if="completedId" :href="'/approvals/' + encodeURIComponent(completedId)" data-testid="linked-workflow-detail">
    {{ tr('查看本次流程', 'View workflow') }}
  </a>
  <MetaRecordApprovalSubmitDialog
    :visible="visible" :client="client" :sheet-id="sheetId" record-id=""
    :title="tr('发起流程', 'Start workflow')" :linked-templates="templates"
    :initial-template-id="templates.length === 1 ? templates[0].id : undefined"
    :scope-key="source" :scope-invalid="!recordIds.length || recordIds.length > 500"
    :load-template="loadTemplate" :preview-batch="preview" :submit-batch="submit"
    @close="close" @batch-submitted="close"
  >
    <template #scope="{ submitting }">
      <div class="linked-start">
        <label v-if="batches.length">
          {{ tr('发起范围', 'Record source') }}
          <select v-model="source" data-testid="linked-workflow-source" :disabled="submitting">
            <option value="selection">{{ tr('手工勾选', 'Selected rows') }} ({{ selection.length }})</option>
            <option v-for="(option, i) in batches" :key="i" :value="String(i)">
              {{ option.value }} ({{ option.recordIds.length }})
            </option>
          </select>
        </label>
        <p v-if="!recordIds.length" role="alert">{{ batches.length
          ? tr('请先勾选记录或选择一个拉取批次。', 'Select rows or choose a pull batch.')
          : tr('请返回表格勾选要发起的记录。', 'Select records in the grid before starting.') }}</p>
        <p v-else-if="recordIds.length > 500" role="alert">{{ tr('一次最多 500 行，请返回表格手动勾选。', 'Select up to 500 rows manually in the grid.') }}</p>
        <p v-else data-testid="linked-workflow-count">
          {{ tr(`本次共 ${recordIds.length} 行，确认后发起一个流程。`, `${recordIds.length} ${recordIds.length === 1 ? 'row' : 'rows'} in one workflow. Review before starting.`) }}
        </p>
      </div>
    </template>
    <template #preview-summary>
      <details open class="linked-start" data-testid="linked-workflow-review">
        <summary>{{ tr('核对本批记录', 'Review records') }} ({{ previewRows.length }})</summary>
        <ol><li v-for="(row, i) in previewRows" :key="row.id">{{ row.label || tr(`第 ${i + 1} 行`, `Row ${i + 1}`) }}</li></ol>
      </details>
    </template>
  </MetaRecordApprovalSubmitDialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { randomUuid } from '../../utils/uuid'
import type { MultitableApiClient } from '../api/client'
import type { BatchPushForm, BatchPushPlan } from '../api/batch-push'
import { getWorkflowOptions, type TemplateLinkRef, type WorkflowOptions } from '../api/batch-workflow-links'
import { MtButton } from '../ui'
import MetaRecordApprovalSubmitDialog from './MetaRecordApprovalSubmitDialog.vue'

const props = defineProps<{ client: MultitableApiClient; sheetId: string; selectedIds: string[] }>()
const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en
const visible = ref(false)
const loading = ref(false)
const notice = ref('')
const completedId = ref('')
const options = shallowRef<WorkflowOptions>()
const source = ref('selection')
const selection = ref<string[]>([])
const batches = computed(() => options.value?.pullBatches ?? [])
const batch = computed(() => source.value === 'selection' ? undefined : batches.value[Number(source.value)])
const recordIds = computed(() => source.value === 'selection' ? selection.value : batch.value?.recordIds ?? [])
const templates = computed(() => (options.value?.links ?? []).filter(link => !link.unavailable).map(link => ({
  id: link.templateId, name: link.name, status: 'published',
})))
const previewRows = ref<Array<{ id: string; label: string }>>([])
let generation = 0
let loaded: { templateId: string; definitionId: string; independentNodeKeys?: string[] } | undefined
let prepared: { planId: string; groupId: string; revision?: string; fingerprint: string } | undefined
// Keep the server's operation identity until the confirmation is acknowledged, even across a
// close/reopen after an uncertain response. A successful start releases the key for a new batch.
const operations = new Map<string, string>()
let confirming = false
const changed = () => new Error(tr('范围、流程或权限已变化，请重新打开并核对。', 'The scope, workflow or permissions changed. Reopen and review.'))

async function open() {
  if (loading.value || visible.value) return
  const own = ++generation
  loading.value = true
  notice.value = ''
  selection.value = [...new Set(props.selectedIds)]
  try {
    const result = await getWorkflowOptions(props.sheetId, () => own === generation)
    if (own !== generation) return
    options.value = result
    if (!templates.value.length) {
      notice.value = tr('本表没有可发起的关联流程，请联系表管理员。', 'No linked workflow available. Contact the sheet manager.')
      return
    }
    source.value = 'selection'
    visible.value = true
  } catch {
    if (own === generation) notice.value = tr('无法读取本表可发起的流程，请重试。', 'Could not load available workflows. Try again.')
  } finally {
    if (own === generation) loading.value = false
  }
}

function close() {
  ++generation
  visible.value = false
  options.value = undefined
  loaded = undefined
  prepared = undefined
  previewRows.value = []
}

async function loadTemplate(templateId: string) {
  const own = ++generation
  loaded = undefined
  prepared = undefined
  const link = options.value?.links.find(item => item.templateId === templateId && !item.unavailable)
  if (!link) throw changed()
  const form = await props.client.getBatchWorkflowForm(props.sheetId, templateId)
  if (generation !== own || form.definitionId !== link.definitionId || form.template.id !== templateId) throw changed()
  loaded = { templateId, definitionId: form.definitionId, independentNodeKeys: form.independentNodeKeys }
  return form.template
}

function scope(body: BatchPushForm) {
  if (!visible.value || !options.value || loaded?.templateId !== body.templateId || !recordIds.value.length ||
    recordIds.value.length > 500 || new Set(recordIds.value).size !== recordIds.value.length) throw changed()
  const request = { ...body, definitionId: loaded.definitionId }
  const templateLink: TemplateLinkRef = {
    templateId: loaded.templateId, definitionId: loaded.definitionId, version: options.value.version,
    ...(batch.value ? { pullBatch: { fieldId: batch.value.fieldId, value: batch.value.value } } : {}),
  }
  const key = JSON.stringify([templateLink, recordIds.value])
  return { key, templateLink, request, fingerprint: JSON.stringify([key, body.formData]) }
}

async function preview(body: BatchPushForm) {
  const own = generation
  const { key, templateLink, request, fingerprint } = scope(body)
  prepared = undefined
  const operationId = operations.get(key) ?? randomUuid()
  operations.set(key, operationId)
  const input = { operationId, recordIds: [...recordIds.value], groupFieldIds: [], templateLink }
  const plan = await props.client.previewBatchPush(props.sheetId, input)
  const group = plan.groups[0]
  const link = plan.workflow?.templateLink
  if (own !== generation || scope(body).fingerprint !== fingerprint || plan.sheetId !== props.sheetId ||
      plan.groups.length !== 1 || !group || link?.templateId !== templateLink.templateId ||
      link.definitionId !== templateLink.definitionId || link.version !== templateLink.version ||
      link.pullBatch?.fieldId !== templateLink.pullBatch?.fieldId || link.pullBatch?.value !== templateLink.pullBatch?.value ||
      group.records.length !== input.recordIds.length ||
      !input.recordIds.every(id => group.records.some(row => row.id === id))) throw changed()
  if (group.instanceId) {
    completedId.value = group.instanceId
    operations.delete(key)
    notice.value = tr('上次发起已成功。', 'The previous start succeeded.')
    close()
    throw changed()
  }
  if (group.records.some(row => row.changed)) {
    // This draft no longer matches the source. Only release an unsubmitted draft.
    if (!group.hasRequest) operations.delete(key)
    throw changed()
  }
  const previews = await props.client.previewBatchRoute(plan.id, [group.id], request)
  if (own !== generation || scope(body).fingerprint !== fingerprint ||
      previews.length !== 1 || previews[0].groupId !== group.id) throw changed()
  // A scalar person field can hold a raw directory id. Only use readable text columns here.
  const titles = plan.fields.filter(field => field.type === 'string' || field.type === 'longText')
  previewRows.value = group.records.map(({ id, data }) => ({
    id, label: titles.map(field => data[field.id]).filter((text): text is string =>
      typeof text === 'string' && !!text.trim()).slice(0, 2).join(' · '),
  }))
  prepared = { planId: plan.id, groupId: group.id, revision: group.revision, fingerprint }
  const { preview } = previews[0]
  return { ...preview, route: preview.route.map(node => loaded?.independentNodeKeys?.includes(node.nodeKey)
    ? { ...node, nodeLabel: node.nodeLabel + tr(' · 独立并行', ' · Independent parallel') } : node) }
}

async function submit(body: BatchPushForm) {
  const { key, request, fingerprint } = scope(body)
  if (confirming || !prepared || prepared.fingerprint !== fingerprint) throw changed()
  const { planId, groupId, revision } = prepared
  const own = generation
  confirming = true
  try {
    let result: BatchPushPlan
    try {
      result = await props.client.sendBatchPushGroup(planId, groupId, request, revision)
    } catch (error) {
      if (own !== generation) throw changed()
      // The server may have committed before a response was lost. Read the same group, never create a second one.
      result = await props.client.getBatchPush(planId)
      const group = result.groups.find(item => item.id === groupId)
      // These two refusals already say, in the user's language, that the records changed or that one was deleted.
      const named = ['BATCH_SOURCE_CHANGED', 'BATCH_RECORD_DELETED'].includes((error as { code?: string } | null)?.code ?? '')
      if (!group?.instanceId) throw !named && group && group.revision !== revision ? changed() : error
    }
    if (own !== generation || result.id !== planId || result.sheetId !== props.sheetId) throw changed()
    const id = result.groups.find(item => item.id === groupId)?.instanceId
    if (!id) throw new Error(tr('未确认发起结果，请重试本批。', 'Start not confirmed. Retry this batch.'))
    operations.delete(key)
    completedId.value = id
    notice.value = tr('已发起一个流程。', 'Workflow started.')
  } finally {
    confirming = false
  }
}

onBeforeUnmount(() => { ++generation })
</script>

<style scoped>
.linked-start { margin: 0 0 12px; padding: 10px 12px; border-radius: 6px; background: var(--el-fill-color-light); }
.linked-start label { display: grid; gap: 6px; }
.linked-start select { padding: 6px; max-width: 100%; }
.linked-start p { margin: 4px 0; }
.linked-start ol { max-height: 150px; overflow: auto; margin-bottom: 0; overflow-wrap: anywhere; }
</style>
