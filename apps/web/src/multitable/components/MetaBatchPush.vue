<template>
  <div class="batch-push-bar">
    <slot v-if="useLinkedEntry !== false" />
    <MtButton v-if="selectedIds.length && !useLinkedEntry" data-testid="batch-push-open" @click="openNew">{{ tr(`下推选中记录 (${selectedIds.length})`, `Push selected records (${selectedIds.length})`) }}</MtButton>
    <MtButton data-testid="batch-push-history" @click="openHistory">{{ tr('批次记录', 'Batch history') }}</MtButton>
  </div>
  <Teleport to="body">
    <div v-if="visible && !formVisible" class="batch-push-overlay" :class="{ 'is-maximized': maximized }" @click.self="close">
      <section ref="panel" class="batch-push" :class="{ 'is-maximized': maximized }" role="dialog" aria-modal="true" tabindex="-1" :aria-label="tr('批量下推', 'Batch push')" @keydown="keydown">
        <header>
          <h3>{{ tr('批量下推', 'Batch push') }}</h3>
          <div class="batch-push-header-actions">
            <MtIconButton data-testid="batch-push-maximize" :aria-label="maximized ? tr('还原', 'Restore') : tr('最大化', 'Maximize')" :aria-pressed="maximized ? 'true' : 'false'" @click="maximized = !maximized">
              <svg v-if="!maximized" viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3" fill="none" stroke="currentColor" stroke-width="1.5" /></svg>
              <svg v-else viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M6 3h7v7M3 6h7v7" fill="none" stroke="currentColor" stroke-width="1.5" /></svg>
            </MtIconButton>
            <MtIconButton :disabled="busy" :aria-label="tr('关闭', 'Close')" @click="close">×</MtIconButton>
          </div>
        </header>
        <div class="batch-push-body">
          <p v-if="busy" role="status">{{ tr('正在处理，请稍候…', 'Processing…') }}</p>
          <p v-if="error" role="alert">{{ error }}</p>
          <template v-if="historyVisible && !plan">
            <p v-if="history.length" role="status">{{ tr(`已加载 ${history.length} 个批次，最近的在前。`, `${history.length} batches loaded, newest first.`) }}</p>
            <p v-else-if="!historyLoading && !historyFailed && !historyCursor">{{ tr('还没有批次记录', 'No batches yet') }}</p>
            <button v-for="item in history" :key="item.id" class="batch-push-history-item" :data-batch-id="item.id" :disabled="busy" @click="loadPlan(item.id)">{{ new Date(item.createdAt).toLocaleString() }} · {{ tr(`${item.sentCount}/${item.groupCount} 组已下推`, `${item.sentCount}/${item.groupCount} groups sent`) }}</button>
            <p v-if="historyLoading" role="status">{{ historyCursor ? tr('正在加载更早的批次…', 'Loading older batches…') : tr('正在加载最近的批次…', 'Loading recent batches…') }}</p>
            <p v-else-if="historyFailed" role="alert">{{ historyCursor ? tr('无法加载更早的批次。', 'Could not load older batches.') : tr('无法加载批次记录。', 'Could not load batch history.') }}</p>
            <MtButton v-if="historyCursor || historyFailed" :disabled="busy || historyLoading" @click="loadHistoryPage">
              {{ historyFailed ? tr('重试加载批次', 'Retry loading batches') : tr('加载更早的批次', 'Load older batches') }}
            </MtButton>
          </template>
          <template v-else-if="!plan">
            <p>{{ tr(`已选 ${selection.length} 条记录`, `${selection.length} records selected`) }}</p>
            <p v-if="selection.length > previewRecordLimit" role="alert">{{ tr('一次最多 500 条记录，请关闭窗口后减少勾选。', 'At most 500 records at a time. Close this window and tick fewer rows.') }}</p>
            <button v-if="settingsFailed" :disabled="busy" @click="loadSettings">{{ tr('重新读取下推设置', 'Reload push settings') }}</button>
            <fieldset :disabled="busy || linkedOnly">
              <label><input v-model="mode" type="radio" value="together" />{{ tr('所选记录合为一批', 'All selected records in one batch') }}</label>
              <label><input v-model="mode" type="radio" value="grouped" />{{ tr('按字段分组，分别下推', 'Group by fields and push separately') }}</label>
              <div v-if="mode === 'grouped'" class="batch-push-fields">
                <p>{{ tr('选择分组字段（最多 3 个）', 'Choose grouping fields (up to 3)') }}</p>
                <label v-for="field in groupableFields" :key="field.id"><input v-model="groupFieldIds" type="checkbox" :value="field.id" :disabled="!groupFieldIds.includes(field.id) && groupFieldIds.length >= 3" />{{ field.name }}</label>
              </div>
            </fieldset>
            <p v-if="!busy && !settingsFailed && !linkedOnly && !defaultTemplateId" data-testid="batch-push-direct-hint">{{ tr('本表没有设置常用流程，不能直接下推。请表管理员在「自动化 → 批次下推与办理设置」里选择。', 'This sheet has no default workflow, so direct push is off. A sheet manager can choose one under Automations → Batch workflow settings.') }}</p>
          </template>
          <template v-else>
            <p data-testid="batch-push-summary">{{ tr(`共 ${plan.groups.length} 组，已下推 ${sentCount} 组。每组对应一个流程。`, `${plan.groups.length} groups; ${sentCount} sent. Each group has one workflow.`) }}</p>
            <p>{{ plan.workflow?.ownerFieldId ? tr('按各组负责人分派，同组多位负责人的办理方式由流程决定。负责人变化后需重新建立批次。', 'Assign each group to its owners. The workflow determines how multiple owners handle it. Owner changes require a new batch.') : tr('办理人由所选流程配置决定。下推后，本批次的记录范围和分组保持不变。', 'The selected workflow determines assignees. Batch membership and grouping stay fixed after preview.') }}</p>
            <label><input type="checkbox" :checked="allUnsentSelected" :disabled="busy || sentCount === plan.groups.length" @change="toggleAll" />{{ tr('选择全部未下推组', 'Select all unsent groups') }}</label>
            <article v-for="group in plan.groups" :key="group.id" class="batch-push-group" :data-group-id="group.id">
              <label><input v-model="selectedGroups" type="checkbox" :value="group.id" :disabled="busy || !!group.instanceId" />
                <strong>{{ groupTitle(group) }}</strong> · {{ tr(`${group.records.length} 条记录`, `${group.records.length} records`) }}
              </label>
              <p v-if="plan.workflow?.ownerFieldId">{{ tr('本组负责人：', 'Group owners: ') }}{{ group.ownerIds?.length ? valueText(group.ownerIds, 'person') : tr('负责人为空或不一致，请补充后重新分组', 'Owners are empty or differ. Correct the records and regroup.') }}</p>
              <span v-if="group.instanceId">{{ tr('已下推', 'Sent') }} · {{ statusLabel(group.status) }} <a :href="`/approvals/${encodeURIComponent(group.instanceId)}`" target="_blank" rel="noopener">{{ tr('查看流程', 'View workflow') }}</a></span>
              <p v-else-if="hasDeleted(group)" class="batch-push-warning">{{ tr('本组有记录已被删除，不能下推。请恢复记录后刷新状态，或重新选择记录建立批次。', 'A record in this group was deleted, so the group cannot be sent. Restore the record and refresh the status, or select records for a new batch.') }}</p>
              <p v-else-if="failures[group.id] || group.errorCode" role="alert">{{ failures[group.id] || tr('本组尚未下推成功，可以重试。', 'This group has not been sent. Retry it.') }}</p>
              <p v-if="!group.instanceId && !hasDeleted(group) && group.records.some(record => record.changed)" class="batch-push-warning">{{ tr('部分记录已变化。重新读取本组后，请核对明细再下推。', 'Some records changed. Reload this group and check its details before sending.') }}</p>
              <MetaBatchPushRecords :fields="planFields" :records="group.records" :format-value="valueText" :fill="maximized" />
              <MtButton v-if="!group.instanceId && !hasDeleted(group) && (failures[group.id] || group.errorCode || group.records.some(record => record.changed))" :disabled="busy" @click="refreshGroup(group.id)">{{ tr('重新读取本组并预览', 'Reload and preview this group') }}</MtButton>
            </article>
          </template>
        </div>
        <footer>
          <MtButton :disabled="busy" @click="close">{{ tr('关闭', 'Close') }}</MtButton>
          <template v-if="!plan && !historyVisible">
            <MtButton :variant="defaultTemplateId ? 'ghost' : 'primary'" :disabled="busy || previewBlocked" data-testid="batch-push-preview" @click="preview()">{{ tr('预览批次', 'Preview batches') }}</MtButton>
            <MtButton variant="primary" :disabled="busy || previewBlocked || !defaultTemplateId" data-testid="batch-push-direct" @click="preview(true)">{{ tr('直接下推', 'Push directly') }}</MtButton>
          </template>
          <template v-if="plan">
            <MtButton v-if="historyVisible" :disabled="busy" @click="backToHistory">{{ tr('返回批次记录', 'Back to batch history') }}</MtButton>
            <MtButton :disabled="busy" @click="loadPlan(plan.id)">{{ tr('刷新状态', 'Refresh status') }}</MtButton>
            <MtButton v-if="retryIds.length" :disabled="busy" @click="sendGroups(retryIds)">{{ tr(`重试已准备的组 (${retryIds.length})`, `Retry prepared groups (${retryIds.length})`) }}</MtButton>
            <MtButton v-if="newIds.length" variant="primary" :disabled="busy" data-testid="batch-push-choose-flow" @click="openForm()">{{ tr(`选择流程并下推 (${newIds.length} 组)`, `Choose workflow and push (${newIds.length} groups)`) }}</MtButton>
          </template>
        </footer>
      </section>
    </div>
  </Teleport>
  <MetaRecordApprovalSubmitDialog
    :visible="formVisible" :sheet-id="sheetId" record-id="" :client="client"
    :title="tr('为所选批次选择流程', 'Choose a workflow for selected batches')" :submit-batch="submitSelected" :preview-batch="previewSelected" :load-template="loadWorkflowForm"
    :initial-template-id="plan?.workflow?.templateId ?? undefined" :lock-template="!!plan?.workflow?.ownerFieldId || plan?.workflow?.resultConfigVersion !== undefined" :managed-field-ids="plan?.workflow?.ownerFieldId ? ['batch_handler_users'] : []"
    :auto-preview="direct" :project-no="formScope?.projectNo"
    @close="closeForm" @batch-submitted="closeForm">
    <template #scope>
      <p v-if="formScope" class="batch-push-scope" data-testid="batch-push-scope">{{ formScope.groups === 1
        ? tr(`本次共 ${formScope.records} 条记录，确认后发起一个流程。`, `${formScope.records} ${formScope.records === 1 ? 'record' : 'records'} in one workflow.`)
        : tr(`本次共 ${formScope.records} 条记录，分 ${formScope.groups} 组，确认后每组发起一个流程。`, `${formScope.records} records in ${formScope.groups} groups, one workflow per group.`) }}</p>
    </template>
  </MetaRecordApprovalSubmitDialog>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useSlots, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type { MetaField } from '../types'
import type { MultitableApiClient } from '../api/client'
import type { BatchPushForm, BatchPushGroup, BatchPushPlan, BatchPushRequest, BatchPushSummary } from '../api/batch-push'
import { MtButton, MtIconButton } from '../ui'
import { isImeKeyEvent } from '../utils/ime-keys'
import { randomUuid } from '../../utils/uuid'
import MetaBatchPushRecords from './MetaBatchPushRecords.vue'
import MetaRecordApprovalSubmitDialog from './MetaRecordApprovalSubmitDialog.vue'
import { formatUserFieldValue, userFieldValueIds } from '../../approvals/detailField'
import { ensureUserNamesResolved, getResolvedUserName } from '../../approvals/directoryResolve'
import type { BatchPushReviewField } from '../utils/batch-push-review'
import { projectNoPrefill, type ProjectNoPrefill } from '../utils/project-no-prefill'
import { dateTimeValueToUtcMs, formatDateTimeInZone, resolveDateTimeTimezone } from '../utils/business-timezone'

const props = defineProps<{ sheetId: string; fields: MetaField[]; sheetFields?: MetaField[]; selectedIds: string[]; client: MultitableApiClient; linkRevision?: number; projectNoFieldId?: string }>()
const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en
const previewRecordLimit = 500
const visible = ref(false); const formVisible = ref(false); const historyVisible = ref(false); const maximized = ref(false)
const busy = ref(false); const error = ref(''); const failures = ref<Record<string, string>>({})
// Groups whose failure says a record was deleted. That message goes once the record is shown again.
const deletedFailures = new Set<string>()
const settingsFailed = ref(false)
const linkedOnly = ref(false)
const defaultTemplateId = ref('')
const direct = ref(false)
// What the open workflow form is about. Taken once: the plan is replaced while its groups are being sent.
const formScope = ref<{ groups: number; records: number; projectNo: ProjectNoPrefill } | null>(null)
// Pick one entry for new launches. Keep history accessible after changing the sheet setup.
// An inconclusive read leaves both commands available, with fresh server checks on opening.
const slots = useSlots()
const useLinkedEntry = ref<boolean>()
watch([() => props.sheetId, () => props.linkRevision], async ([sheetId], _old, onCleanup) => {
  if (!slots.default || !sheetId) return
  let active = true
  onCleanup(() => { active = false })
  try {
    const metadata = await props.client.getBatchWorkflowSettings(sheetId)
    if (active) useLinkedEntry.value = !!metadata.requiresTemplateLink
  } catch {
    if (active) useLinkedEntry.value = undefined
  }
}, { immediate: true })
const history = ref<BatchPushSummary[]>([]); const plan = ref<BatchPushPlan | null>(null)
const historyCursor = ref<string | null>(null)
const historyLoading = ref(false)
const historyFailed = ref(false)
let historyGeneration = 0
const selection = ref<string[]>([]); const mode = ref('together'); const groupFieldIds = ref<string[]>([])
const previewBlocked = computed(() => settingsFailed.value || linkedOnly.value || !selection.value.length || selection.value.length > previewRecordLimit || (mode.value === 'grouped' && !groupFieldIds.value.length))
const selectedGroups = ref<string[]>([]); const panel = ref<HTMLElement | null>(null)
let disposed = false; let operationId = ''; let previewFingerprint = ''; let opener: HTMLElement | null = null
let formGeneration = 0
let loadedForm: { templateId: string; definitionId: string; independentNodeKeys?: string[] } | null = null
async function loadWorkflowForm(templateId: string) {
  const own = ++formGeneration
  loadedForm = null
  const response = await props.client.getBatchWorkflowForm(props.sheetId, templateId)
  if (!disposed && own === formGeneration) loadedForm = { templateId, definitionId: response.definitionId, independentNodeKeys: response.independentNodeKeys }
  return response.template
}
function pinnedRequest(request: BatchPushForm): BatchPushRequest {
  if (disposed || !loadedForm || loadedForm.templateId !== request.templateId) throw new Error(tr('请重新选择流程并预览', 'Select the workflow again and preview it'))
  return { ...request, definitionId: loadedForm.definitionId }
}
const groupableFields = computed(() => props.fields.filter(field => ['string', 'longText', 'number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect', 'person'].includes(field.type)))
const chosen = computed(() => plan.value?.groups.filter(group => selectedGroups.value.includes(group.id) && !group.instanceId && !group.records.some(record => record.changed)) ?? [])
const newIds = computed(() => chosen.value.filter(group => !group.hasRequest).map(group => group.id))
const retryIds = computed(() => chosen.value.filter(group => group.hasRequest).map(group => group.id))
const sentCount = computed(() => plan.value?.groups.filter(group => group.instanceId).length ?? 0)
const allUnsentSelected = computed(() => !!plan.value?.groups.filter(group => !group.instanceId).length && plan.value.groups.every(group => group.instanceId || selectedGroups.value.includes(group.id)))
const hasDeleted = (group: BatchPushGroup) => group.records.some(record => record.missing)
// The server sends a stored field type, which can be an older spelling, and no settings. The open sheet has both.
const planFields = computed<BatchPushReviewField[]>(() => plan.value?.fields.map(field => {
  const known = (props.sheetFields ?? props.fields).find(item => item.id === field.id)
  return known ? { ...field, type: known.type, property: known.property } : field
}) ?? [])
function valueText(value: unknown, type: string, property?: Record<string, unknown>) {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return tr('（空）', '(empty)')
  if (type === 'dateTime') return formatDateTimeInZone(value, resolveDateTimeTimezone(property)) ?? String(value)
  if (type === 'person') return formatUserFieldValue(value, getResolvedUserName, isZh.value)
  if (typeof value === 'boolean') return value ? tr('是', 'Yes') : tr('否', 'No')
  if (Array.isArray(value)) return value.filter(item => typeof item === 'string' || typeof item === 'number').join('、') || '—'
  return typeof value === 'object' ? '—' : String(value)
}
/** Groups split on the exact time. Seconds that the cells leave out are what tells two such groups apart. */
function groupValueText(value: unknown, type: string, property?: Record<string, unknown>) {
  const ms = type === 'dateTime' ? dateTimeValueToUtcMs(value, resolveDateTimeTimezone(property)) : null
  const text = valueText(value, type, property)
  return ms !== null && ms % 60_000 !== 0 ? text + new Date(ms).toISOString().slice(16, 23).replace('.000', '') : text
}
function groupTitle(group: BatchPushGroup) {
  if (!plan.value?.groupFieldIds.length) return tr('所选记录', 'Selected records')
  return plan.value.groupFieldIds.map((id, index) => {
    const field = planFields.value.find(field => field.id === id)
    return `${field?.name ?? ''}：${groupValueText(group.values[index], field?.type ?? '', field?.property)}`
  }).join(' / ')
}
function statusLabel(status: string) {
  return ({ pending: tr('处理中', 'In progress'), approved: tr('已完成', 'Completed'), rejected: tr('已驳回', 'Rejected'), cancelled: tr('已撤销', 'Cancelled') } as Record<string, string>)[status] || tr('查看流程状态', 'View workflow status')
}
async function open() {
  maximized.value = false
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
  visible.value = true; error.value = ''; failures.value = {}; plan.value = null
  await nextTick(); panel.value?.focus()
}
async function openNew() {
  if (busy.value) return
  resetHistory()
  selection.value = [...new Set(props.selectedIds)]; mode.value = 'together'; groupFieldIds.value = []
  operationId = randomUuid(); previewFingerprint = ''; historyVisible.value = false
  await open()
  await loadSettings()
}
async function loadSettings() {
  if (busy.value) return
  busy.value = true; settingsFailed.value = false; linkedOnly.value = false; error.value = ''; defaultTemplateId.value = ''
  try {
    const settings = await props.client.getBatchWorkflowSettings(props.sheetId)
    if (disposed) return
    if (settings.requiresTemplateLink) {
      linkedOnly.value = true
      if (slots.default) useLinkedEntry.value = true
      error.value = tr('本表已关联流程，请关闭此窗口，点击「发起流程」。', 'This sheet has linked workflows. Close this window and choose Start workflow.')
      return
    }
    defaultTemplateId.value = settings.templateId ?? ''
    groupFieldIds.value = [...(settings.groupFieldIds ?? [])]
    mode.value = groupFieldIds.value.length ? 'grouped' : 'together'
  } catch (e) { if (!disposed) { settingsFailed.value = true; error.value = e instanceof Error ? e.message : tr('读取下推设置失败，请重试', 'Unable to read push settings. Retry.') } }
  finally { busy.value = false }
}
function resetHistory() {
  ++historyGeneration
  history.value = []
  historyCursor.value = null
  historyLoading.value = false
  historyFailed.value = false
}
function openHistory() {
  if (busy.value || visible.value) return
  resetHistory()
  historyVisible.value = true
  void open()
  void loadHistoryPage()
}
async function loadHistoryPage() {
  if (!visible.value || !historyVisible.value || plan.value || historyLoading.value || busy.value || disposed) return
  const own = historyGeneration
  historyLoading.value = true
  historyFailed.value = false
  try {
    const page = await props.client.listBatchPushPage(props.sheetId, historyCursor.value ?? undefined)
    if (own !== historyGeneration) return
    const seen = new Set(history.value.map(item => item.id))
    for (const item of page.items) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      history.value.push(item)
    }
    historyCursor.value = page.nextCursor
  } catch {
    if (own === historyGeneration) historyFailed.value = true
  } finally {
    if (own === historyGeneration) historyLoading.value = false
  }
}
async function backToHistory() {
  if (busy.value || !historyVisible.value || !plan.value) return
  const { id, groups } = plan.value
  history.value = history.value.map(item => item.id === id ? { ...item, sentCount: sentCount.value, groupCount: groups.length } : item)
  plan.value = null
  error.value = ''
  failures.value = {}
  await nextTick()
  const row = [...(panel.value?.querySelectorAll<HTMLElement>('.batch-push-history-item') ?? [])].find(element => element.dataset.batchId === id)
  if (row) row.focus()
  else panel.value?.focus()
}
function install(value: BatchPushPlan, select = false) {
  if (disposed) return
  plan.value = value
  for (const group of value.groups) if (deletedFailures.has(group.id) && !hasDeleted(group)) { deletedFailures.delete(group.id); delete failures.value[group.id] }
  const people = value.fields.filter(field => field.type === 'person')
  ensureUserNamesResolved(value.groups.flatMap(group => [
    ...value.groupFieldIds.flatMap((id, index) => people.some(field => field.id === id) ? userFieldValueIds(group.values[index]) : []),
    ...group.records.flatMap(record => people.flatMap(field => userFieldValueIds(record.data[field.id]))),
  ]))
  selectedGroups.value = value.groups.filter(group => !group.instanceId && (select || selectedGroups.value.includes(group.id))).map(group => group.id)
}
async function preview(skipReview = false) {
  if (busy.value || previewBlocked.value) return
  const fields = mode.value === 'grouped' ? [...groupFieldIds.value] : []
  const fingerprint = JSON.stringify([selection.value, fields])
  // A lost preview response reuses its operation id; changing the draft starts a different plan.
  if (previewFingerprint && previewFingerprint !== fingerprint) operationId = randomUuid()
  previewFingerprint = fingerprint; busy.value = true; error.value = ''
  try {
    install(await props.client.previewBatchPush(props.sheetId, { operationId, recordIds: [...selection.value], groupFieldIds: fields }), true)
    if (skipReview && !disposed) {
      error.value = directRefusal()
      if (!error.value) openForm(true)
    }
  }
  catch (e) { error.value = e instanceof Error ? e.message : tr('预览失败', 'Preview failed') }
  finally { busy.value = false }
}
/** Why the saved batch needs a look at its groups first. Decided from that batch: the settings read earlier can be old. */
function directRefusal() {
  const saved = plan.value
  if (!saved) return tr('预览失败', 'Preview failed')
  if (saved.groups.some(group => group.records.some(record => record.changed || record.missing))) return tr('有记录已变化或被删除，没有直接下推。请先核对下面的分组。', 'Some records changed or were deleted, so nothing was sent. Check the groups below first.')
  if (saved.workflow?.ownerFieldId && saved.groups.some(group => !group.ownerIds?.length)) return tr('有分组的负责人为空或不一致，没有直接下推。请补充负责人后重新建立批次。', 'Some groups have no owner or differing owners, so nothing was sent. Correct them and create a new batch.')
  if (!saved.workflow?.templateId) return tr('本表已不再设置常用流程，没有直接下推。请核对分组后选择流程。', 'This sheet no longer has a default workflow, so nothing was sent. Check the groups and choose a workflow.')
  if (!newIds.value.length || newIds.value.length !== saved.groups.length) return tr('部分分组已经处理过，没有直接下推。请先核对下面的分组。', 'Some groups were already handled, so nothing was sent. Check the groups below first.')
  return ''
}
function openForm(skipReview = false) {
  const groups = chosen.value.filter(group => !group.hasRequest)
  const records = groups.flatMap(group => group.records)
  formScope.value = { groups: groups.length, records: records.length, projectNo: projectNoPrefill(planFields.value, records.map(record => record.data), props.projectNoFieldId) }
  direct.value = skipReview
  formVisible.value = true
}
async function loadPlan(id: string) {
  if (busy.value) return
  const selectUnsent = plan.value?.id !== id
  const fromHistory = historyVisible.value && !plan.value
  busy.value = true; error.value = ''
  try {
    install(await props.client.getBatchPush(id), selectUnsent)
    if (fromHistory && !disposed) { await nextTick(); panel.value?.focus() }
  }
  catch (e) { error.value = e instanceof Error ? e.message : tr('读取失败', 'Unable to load') }
  finally { busy.value = false }
}
async function refreshGroup(id: string) {
  if (busy.value || !plan.value) return
  busy.value = true; error.value = ''
  try { install(await props.client.refreshBatchPushGroup(plan.value.id, id)); delete failures.value[id] }
  catch (e) { error.value = e instanceof Error ? e.message : tr('读取失败', 'Unable to load') }
  finally { busy.value = false }
}
async function sendGroups(ids: string[], request?: BatchPushRequest) {
  if (busy.value || !plan.value) return
  // Each response replaces the plan. Send the revisions that were on screen when the user confirmed.
  const { id: pushId, groups } = plan.value; busy.value = true; error.value = ''
  try {
    for (const id of [...ids]) {
      if (disposed) break
      try { install(await props.client.sendBatchPushGroup(pushId, id, request, groups.find(group => group.id === id)?.revision)); delete failures.value[id] }
      catch (e) {
        failures.value[id] = e instanceof Error ? e.message : tr('下推失败', 'Push failed')
        if ((e as { code?: string } | null)?.code === 'BATCH_RECORD_DELETED') deletedFailures.add(id); else deletedFailures.delete(id)
      }
    }
    // Recover successful commits with lost responses, and discover prepared requests for retry.
    if (!disposed) install(await props.client.getBatchPush(pushId))
  } catch (e) { error.value = e instanceof Error ? e.message : tr('刷新状态失败，请从批次记录重试', 'Could not refresh status. Resume from batch history.') }
  finally { busy.value = false }
}
async function submitSelected(request: BatchPushForm) { await sendGroups([...newIds.value], pinnedRequest(request)) }
async function previewSelected(request: BatchPushForm) {
  if (!plan.value) throw new Error(tr('请先预览本批记录', 'Preview the batch first'))
  const form = loadedForm
  const previews = await props.client.previewBatchRoute(plan.value.id, [...newIds.value], pinnedRequest(request))
  if (disposed || loadedForm !== form) throw new Error(tr('流程已变化，请重新预览', 'Workflow changed. Preview it again'))
  // The dialog sees one combined list, where a group without steps would go unnoticed.
  const idle = direct.value ? plan.value?.groups.find(group => newIds.value.includes(group.id) && !previews.find(item => item.groupId === group.id)?.preview.route.length) : undefined
  if (idle) throw new Error(tr(`第 ${idle.position + 1} 组没有可展示的人工环节，不能确认。请核对所选流程。`, `Group ${idle.position + 1} has no human steps to display, so this cannot be confirmed. Check the selected workflow.`))
  return { batchGroups: previews, truncated: previews.some(item => item.preview.truncated), route: previews.flatMap(item => item.preview.route.map(node => ({ ...node,
    nodeKey: `${item.groupId}:${node.nodeKey}`,
    nodeLabel: `${tr(`第 ${item.position + 1} 组`, `Group ${item.position + 1}`)} · ${node.nodeLabel}${form?.independentNodeKeys?.includes(node.nodeKey) ? tr(' · 独立并行', ' · Independent parallel') : ''}`,
  }))) }
}
async function closeForm() { if (!busy.value) { ++formGeneration; loadedForm = null; formVisible.value = false; await nextTick(); panel.value?.focus() } }
function toggleAll() { selectedGroups.value = allUnsentSelected.value ? [] : plan.value?.groups.filter(group => !group.instanceId).map(group => group.id) ?? [] }
function close() {
  if (busy.value) return
  visible.value = false
  resetHistory()
  opener?.focus()
}
function keydown(event: KeyboardEvent) {
  // Input methods use Escape to cancel a composition. Do not close or move focus on those keys.
  if (isImeKeyEvent(event)) return
  if (event.key === 'Escape') { event.stopPropagation(); close(); return }
  if (event.key !== 'Tab') return
  const controls = [...(panel.value?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), a[href], summary') ?? [])].filter(element => element.getClientRects().length)
  const first = controls[0]; const last = controls.at(-1)
  if (!first) { event.preventDefault(); panel.value?.focus() }
  else if (event.shiftKey && (document.activeElement === first || document.activeElement === panel.value)) { event.preventDefault(); last?.focus() }
  else if (!event.shiftKey && (document.activeElement === last || document.activeElement === panel.value)) { event.preventDefault(); first.focus() }
}
onBeforeUnmount(() => { disposed = true; ++formGeneration; loadedForm = null; resetHistory() })
</script>

<style scoped>
.batch-push-bar { display: flex; gap: 8px; padding: 6px 12px; flex-wrap: wrap; }
.batch-push-overlay { position: fixed; inset: 0; z-index: 109; background: #0005; padding: 16px; display: grid; place-items: center; }
.batch-push-overlay.is-maximized { padding: var(--ms-space-2, 8px); place-items: stretch; }
.batch-push { width: min(960px, 100%); max-width: 100%; max-height: calc(100dvh - 32px); min-width: 0; display: flex; flex-direction: column; background: var(--ms-bg-card, #fff); border-radius: 10px; color: var(--ms-text-1); }
.batch-push.is-maximized { width: 100%; height: calc(100dvh - 2 * var(--ms-space-2, 8px)); max-height: none; border-radius: var(--ms-radius-md, 8px); }
header, footer { display: flex; align-items: center; gap: 8px; padding: 12px 16px; flex-wrap: wrap; }
header { justify-content: space-between; border-bottom: 1px solid var(--ms-border); } footer { justify-content: flex-end; border-top: 1px solid var(--ms-border); }
.batch-push-header-actions { display: flex; align-items: center; gap: var(--ms-space-1, 4px); flex: none; }
h3 { margin: 0; font-size: 16px; min-width: 0; }.batch-push-body { padding: 16px; overflow: auto; min-height: 0; min-width: 0; max-width: 100%; }
fieldset { border: 0; padding: 0; } fieldset > label { display: block; margin: 10px 0; }
.batch-push-scope { margin: 0; }
input { margin-inline-end: 6px; }.batch-push-fields { display: flex; flex-wrap: wrap; gap: 12px; }.batch-push-fields p { width: 100%; }
.batch-push-group { margin-top: 12px; padding: 12px; border: 1px solid var(--ms-border); border-radius: 6px; min-width: 0; max-width: 100%; }.batch-push-group > span { display: block; margin: 6px 0; }
.batch-push-history-item { display: block; width: 100%; text-align: start; padding: 12px; margin-block: 6px; border: 1px solid var(--ms-border); background: transparent; color: inherit; border-radius: 6px; }
[role="alert"], .batch-push-warning { color: var(--ms-color-danger, #b42318); }
</style>
