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
    :load-template="loadTemplate" :preview-batch="preview" :submit-batch="submit" auto-preview :project-no="projectNo"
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
      <details v-if="review" open class="linked-start" data-testid="linked-workflow-review">
        <summary>{{ tr('核对本批记录', 'Review records') }} ({{ review.rows.length }})</summary>
        <ol><li v-for="(row, i) in review.rows" :key="row.id">{{ batchRecordLabel(review, row.data, tr(`第 ${i + 1} 行`, `Row ${i + 1}`), isZh) }}</li></ol>
      </details>
    </template>
  </MetaRecordApprovalSubmitDialog>
</template>

<script lang="ts">
import { getAuthPrincipalKey, onAuthSessionSwitch } from '../../composables/authPrincipal'

// Computing the recipients saves a draft batch on the server, and switching view, sheet or page replaces this
// component. The drafts are kept here, in memory only, so opening the same sheet, workflow and records again
// continues the saved draft, also after a start whose answer was lost. They belong to one signed-in user.
interface Draft { operationId: string; recordIds: string[] }
const draftLimit = 100
const drafts = new Map<string, Draft>()
let draftOwner = ''
function principal() {
  try { return getAuthPrincipalKey() } catch { return null }
}
function draftsOf(owner: string) {
  if (owner !== draftOwner) { drafts.clear(); draftOwner = owner }
  return drafts
}
// A new token for the same user keeps the drafts.
onAuthSessionSwitch(() => { if (principal() !== draftOwner) draftsOf('') })
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { randomUuid } from '../../utils/uuid'
import type { MultitableApiClient } from '../api/client'
import type { BatchPushField, BatchPushForm, BatchPushGroup, BatchPushPlan } from '../api/batch-push'
import { getWorkflowOptions, type TemplateLinkRef, type WorkflowOptions } from '../api/batch-workflow-links'
import { MtButton } from '../ui'
import type { MetaField, MetaRecord } from '../types'
import { projectNoPrefill } from '../utils/project-no-prefill'
import { batchRecordLabel, resolveBatchLabelPeople } from '../utils/batch-record-label'
import MetaRecordApprovalSubmitDialog from './MetaRecordApprovalSubmitDialog.vue'

const props = defineProps<{
  client: MultitableApiClient; sheetId: string; selectedIds: string[]
  /** Columns this user can see and the rows the workbench has loaded. Only the project number is read from them. */
  fields?: MetaField[]; rows?: MetaRecord[]; projectNoFieldId?: string
}>()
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
// Taken on opening, so a grid refresh behind the dialog does not change the form. A preview brings its rows up to date.
const loadedSheet = shallowRef<{ fields: BatchPushField[]; rows: Map<string, Record<string, unknown>> }>({ fields: [], rows: new Map() })
const projectNo = computed(() => projectNoPrefill(loadedSheet.value.fields, recordIds.value.map(id => loadedSheet.value.rows.get(id)), props.projectNoFieldId))
const templates = computed(() => (options.value?.links ?? []).filter(link => !link.unavailable).map(link => ({
  id: link.templateId, name: link.name, status: 'published',
})))
const review = shallowRef<{ fields: BatchPushField[]; labelFieldIds?: string[]; rows: BatchPushGroup['records'] }>()
let generation = 0
let loaded: { templateId: string; definitionId: string; independentNodeKeys?: string[] } | undefined
let prepared: { planId: string; groupId: string; revision?: string; fingerprint: string } | undefined
let confirming = false
// Without a readable user, drafts are not shared beyond this component.
const mountId = randomUuid()
function draftFor(key: string) {
  const own = draftsOf(principal() ?? mountId)
  const draft = own.get(key) ?? { operationId: randomUuid(), recordIds: [...recordIds.value] }
  own.delete(key)
  own.set(key, draft)
  if (own.size > draftLimit) own.delete(own.keys().next().value!)
  return draft
}
const changed = () => new Error(tr('范围、流程或权限已变化，请重新打开并核对。', 'The scope, workflow or permissions changed. Reopen and review.'))

async function open() {
  if (loading.value || visible.value) return
  const own = ++generation
  loading.value = true
  notice.value = ''
  selection.value = [...new Set(props.selectedIds)]
  loadedSheet.value = { fields: [...(props.fields ?? [])], rows: new Map(props.rows?.map(row => [row.id, { ...row.data }])) }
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
  } catch (error) {
    if (own !== generation) return
    notice.value = (error as { status?: number } | null)?.status === 403
      ? tr('您的账号现在不能从这里发起流程：可能没有审批权限，也可能不能再查看这张表。请联系管理员。', 'Your account cannot start workflows here: it may lack approval permission, or may no longer read this sheet. Ask an administrator.')
      : tr('无法读取本表可发起的流程，请重试。', 'Could not load available workflows. Try again.')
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
  review.value = undefined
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
  // The order in which the rows were ticked does not make another batch.
  const key = JSON.stringify([props.sheetId, templateLink, [...recordIds.value].sort()])
  return { key, templateLink, request, fingerprint: JSON.stringify([key, body.formData]) }
}

async function preview(body: BatchPushForm) {
  const own = generation
  const { key, templateLink, request, fingerprint } = scope(body)
  prepared = undefined
  const draft = draftFor(key)
  const input = { operationId: draft.operationId, recordIds: [...draft.recordIds], groupFieldIds: [], templateLink }
  const checked = (plan: BatchPushPlan) => {
    const group = plan.groups[0]
    const link = plan.workflow?.templateLink
    if (own !== generation || scope(body).fingerprint !== fingerprint || plan.sheetId !== props.sheetId ||
        plan.groups.length !== 1 || !group || link?.templateId !== templateLink.templateId ||
        link.definitionId !== templateLink.definitionId || link.version !== templateLink.version ||
        link.pullBatch?.fieldId !== templateLink.pullBatch?.fieldId || link.pullBatch?.value !== templateLink.pullBatch?.value ||
        group.records.length !== input.recordIds.length ||
        !input.recordIds.every(id => group.records.some(row => row.id === id))) throw changed()
    return group
  }
  let plan = await props.client.previewBatchPush(props.sheetId, input)
  let group = checked(plan)
  // A saved draft can be older than an edit of its rows. Nothing is confirmed yet, so bring the same draft up to date.
  if (!group.instanceId && group.records.some(row => row.changed) && !group.records.some(row => row.missing)) {
    plan = await props.client.refreshBatchPushGroup(plan.id, group.id)
    group = checked(plan)
  }
  if (group.instanceId) {
    completedId.value = group.instanceId
    drafts.delete(key)
    notice.value = tr('上次发起已成功。', 'The previous start succeeded.')
    close()
    throw changed()
  }
  if (group.records.some(row => row.changed)) {
    // This draft no longer matches the source. Only release an unsubmitted draft.
    if (!group.hasRequest) drafts.delete(key)
    throw changed()
  }
  // A preview replaces the reviewed rows, including values no longer readable. Keep the other
  // loaded rows for a scope switch, and use the current names and types of still-visible fields.
  const visibleIds = new Set(loadedSheet.value.fields.map(field => field.id))
  const fields = plan.fields.filter(field => visibleIds.has(field.id))
  const rows = new Map(loadedSheet.value.rows)
  for (const record of group.records) {
    if (rows.has(record.id)) rows.set(record.id, record.data)
  }
  loadedSheet.value = { fields, rows }
  const previews = await props.client.previewBatchRoute(plan.id, [group.id], request)
  if (own !== generation || scope(body).fingerprint !== fingerprint ||
      previews.length !== 1 || previews[0].groupId !== group.id) throw changed()
  review.value = { fields: plan.fields, labelFieldIds: previews[0].labelFieldIds, rows: group.records }
  resolveBatchLabelPeople(review.value)
  prepared = { planId: plan.id, groupId: group.id, revision: group.revision, fingerprint }
  const { preview } = previews[0]
  return { ...preview, batchGroups: previews, route: preview.route.map(node => loaded?.independentNodeKeys?.includes(node.nodeKey)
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
    // The next start of these records is a new batch.
    drafts.delete(key)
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
