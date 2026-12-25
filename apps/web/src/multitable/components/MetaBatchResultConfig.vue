<template>
  <details ref="panel" class="batch-result-config" @toggle="onToggle">
    <summary>{{ tr('批次下推与办理设置', 'Batch workflow settings') }}</summary>
    <p>{{ tr('勾选办理人需要填写的列。串行和共同办理的结果直接回写来源表。独立并行办理的结果按人保存在流程中。配置仅用于之后下推的批次。', 'Choose columns for handlers to fill. Serial and shared steps write to the source table. Independent parallel steps keep each person’s results in the workflow. Changes apply to future batches only.') }}</p>
    <p v-if="loading" role="status">{{ tr('正在读取…', 'Loading…') }}</p>
    <fieldset v-if="config" :disabled="busy || loading">
      <p v-if="proposalInvalid" role="alert" data-testid="batch-config-proposal-invalid">{{ tr('待审方案无法读取，没有载入任何设置。可以选择仅保留表结构来清除它，不会自动套用。', 'The pending proposal could not be read, so nothing was loaded. You can keep only the table structure to clear it. It is not applied automatically.') }}</p>
      <section v-if="proposalInvalid" class="batch-config-proposal" data-testid="batch-config-proposal-invalid-actions">
        <p v-if="structureArmed" role="alert" data-testid="batch-config-proposal-structure-warn">{{ tr('这会放弃未保存的设置，并清除无法读取的方案，只保留表结构。请再确认一次。', 'This discards unsaved settings and the unreadable proposal, keeping only the table structure. Confirm again.') }}</p>
        <MtButton data-testid="batch-config-proposal-structure" @click="saveStructure">{{ structureArmed ? tr('确认仅保留表结构', 'Confirm structure only') : tr('仅保留表结构', 'Keep table structure only') }}</MtButton>
      </section>
      <MetaBatchConfigProposal
        v-else-if="readyProposal"
        :loaded="proposalLoaded"
        :load-blocked="proposalLoadBlocked"
        :acknowledged="proposalAcknowledged"
        :structure-armed="structureArmed"
        :publication="proposalPublication"
        :definition-differs="proposalDiffers"
        :nodes="proposalNodes"
        :field-problems="proposalFieldRows"
        :advisory-problems="proposalAdvisoryRows"
        :missing-handler-count="missingHandlerCount"
        @load="loadProposalIntoForm"
        @update:acknowledged="acknowledgeProposal"
        @update:identities-ready="onIdentitiesReady"
        @keep-structure="saveStructure"
      />
      <label class="batch-result-config__label">{{ tr('常用流程', 'Default workflow') }}
        <select v-model="templateId" data-testid="batch-config-template" @change="checkTemplate">
          <option value="">{{ tr('每次下推时选择', 'Choose each time') }}</option>
          <option v-if="templateId && !templates.some(item => item.id === templateId)" :value="templateId">{{ tr('已配置的流程（请核对可用性）', 'Configured workflow (check availability)') }}</option>
          <option v-for="item in templates" :key="item.id" :value="item.id">{{ item.name || tr('未命名流程', 'Untitled workflow') }}</option>
        </select>
      </label>
      <button type="button" data-testid="batch-config-refresh-templates" :disabled="templateListLoading || templateChecking" @click="refreshTemplates">{{ templateListLoading ? tr('正在刷新…', 'Refreshing…') : tr('刷新流程列表', 'Refresh workflows') }}</button>
      <p v-if="templateId"><a :href="`/approval-templates/${encodeURIComponent(templateId)}/simple-edit`" target="_blank" rel="noopener">{{ tr('修改此流程', 'Edit this workflow') }}</a></p>
      <p v-if="templateListError" role="alert">{{ templateListError }}</p>
      <p v-if="templateError" role="alert">{{ templateError }} <button type="button" @click="checkTemplate">{{ tr('重新读取流程', 'Reload workflow') }}</button></p>
      <p v-if="templates.length >= 200">{{ tr('列表仅显示前 200 个流程。', 'Only the first 200 workflows are listed.') }}</p>
      <p><a href="/approval-templates/quick-start" target="_blank" rel="noopener">{{ tr('新建简易流程', 'Create a simple workflow') }}</a></p>
      <p><a href="/approval-templates/quick-start?batchOwners=1" target="_blank" rel="noopener">{{ tr('新建按批次负责人办理的简易流程', 'Create a simple workflow using batch owners') }}</a></p>
      <p>{{ tr('在新窗口启用流程后，返回这里刷新流程列表，再选择常用流程。刷新会保留当前未保存的设置。', 'After publishing in the new window, return here, refresh workflows and choose a default. Refreshing preserves your unsaved settings.') }}</p>
      <label class="batch-result-config__label">{{ tr('办理人来源', 'Assign handlers from') }}
        <select v-model="ownerFieldId" data-testid="batch-config-owner" @change="ownerChanged">
          <option value="">{{ tr('沿用流程里的人员配置', 'Workflow assignee settings') }}</option>
          <option v-for="field in personFields" :key="field.id" :value="field.id">{{ field.name }}</option>
        </select>
      </label>
      <p v-if="ownerFieldId">{{ tr('将按该负责人列分组，同组多位负责人的办理方式由流程决定。下推前可继续勾选需要发送的组。', 'Groups use this owner column. The workflow determines how multiple owners handle each group. You can select which groups to send.') }}</p>
      <p v-if="ownerFieldId && !templateChecking && !supportsOwners" role="alert">{{ tr('请选择支持“来自批次负责人”的已启用流程，或通过上方入口新建。', 'Select a published workflow supporting batch owners, or create one above.') }}</p>
      <p>{{ tr('默认分组（可选，最多 3 列；留空则选中的记录合为一批）', 'Default grouping (optional, up to 3 columns; empty means one batch)') }}</p>
      <div class="batch-result-config__groups"><label v-for="field in groupFields" :key="field.id"><input v-model="groupFieldIds" type="checkbox" :value="field.id" :disabled="field.id === ownerFieldId || (!groupFieldIds.includes(field.id) && groupFieldIds.length >= 3)" />{{ field.name }}</label><label v-for="id in unavailableGroupIds" :key="id"><input v-model="groupFieldIds" type="checkbox" :value="id" />{{ tr('不可用的分组列', 'Unavailable grouping column') }}</label></div>
      <h5>{{ tr('默认结果列（最多 20 列）', 'Default result columns (up to 20)') }}</h5>
      <p v-if="independentSteps.length">{{ tr(`${independentSteps.join('、')} 采用独立并行。每人逐条保存或跳过，未设置结果列时逐条确认或跳过。全员办理后流程继续。`, `${independentSteps.join(', ')} · Independent parallel handling. Each person saves or skips every record, or confirms or skips if there are no result columns. The workflow continues when everyone finishes.`) }}</p>
      <div v-for="choice in fieldChoices(defaultFields)" :key="choice.id" class="batch-result-config__field">
        <label><input type="checkbox" :checked="!!choice.entry" :disabled="!choice.entry && defaultFields.length >= MAX_FIELDS" @change="toggleField(defaultFields, choice)" />{{ choice.label }}</label>
        <label v-if="choice.entry && choice.available"><input v-model="choice.entry.required" type="checkbox" />{{ tr('每条必填', 'Required per record') }}</label>
      </div>
      <p v-if="handlerMissing" role="alert" data-testid="batch-config-handler-required">{{ tr('所选流程没有「办理」环节，结果列无人可填，不能保存。请在流程里加「办理」环节，换一个流程，或取消勾选结果列。', 'The selected workflow has no handler step, so nobody could fill the result columns and this cannot be saved. Add a handler step, choose another workflow, or clear the result columns.') }}</p>
      <p v-else-if="!templateId && defaultFields.length" data-testid="batch-config-handler-hint">{{ tr('已勾选结果列，下推时请选择含「办理」环节的流程。', 'Result columns are selected. Choose a workflow with a handler step when sending.') }}</p>
      <p v-if="missingGroups">{{ tr('部分已配置的分组列不可用，请核对分组后保存。', 'Some configured grouping columns are unavailable. Review grouping before saving.') }}</p>
      <div v-if="staleBinding && !templateChecking" role="alert">
        <p>{{ published
          ? tr('办理环节的结果列绑定到另一已发布版本。请核对当前环节并确认绑定，或清除所有环节覆盖。', 'Handler overrides are bound to a different published version. Review the current steps and confirm the binding, or clear all handler overrides.')
          : tr('无法核对已绑定的办理环节。请选择可用的已发布流程，或清除所有环节覆盖。', 'The bound handler steps could not be verified. Select an available published workflow or clear all handler overrides.') }}</p>
        <button type="button" @click="clearOverrides">{{ tr('清除所有环节覆盖', 'Clear all handler overrides') }}</button>
      </div>
      <details v-if="published && (published.handlers.length || boundDefinition)" :open="staleBinding || !!unavailableHandlers.length || undefined" class="batch-result-config__advanced">
        <summary>{{ tr('按办理环节设置结果列（高级）', 'Result columns by handler (advanced)') }}</summary>
        <p>{{ tr('默认列适用于所有办理环节。最多可覆盖 50 个环节，每个列表最多 20 列。', 'Default columns apply to every handler. You can override up to 50 steps, with up to 20 columns per list.') }}</p>
        <div v-for="node in published.handlers" :key="node.key" class="batch-result-config__step">
          <label class="batch-result-config__label">{{ node.name || tr('未命名办理环节', 'Untitled handler') }}
            <span v-if="node.independent">{{ tr('独立并行', 'Independent parallel') }}</span>
            <select :value="overrides.get(node.key)?.mode ?? 'inherit'" @change="setMode(node.key, $event)">
              <option value="inherit">{{ tr('使用默认列', 'Use default columns') }}</option>
              <option value="custom" :disabled="!overrides.has(node.key) && overrides.size >= MAX_OVERRIDES">{{ tr('自定义结果列', 'Custom columns') }}</option>
              <option value="none" :disabled="!overrides.has(node.key) && overrides.size >= MAX_OVERRIDES">{{ node.independent ? tr('仅确认或跳过', 'Confirm or skip only') : tr('不填写结果', 'No results') }}</option>
            </select>
          </label>
          <template v-if="overrides.get(node.key)?.mode === 'custom'">
            <div v-for="choice in fieldChoices(overrides.get(node.key)!.fields)" :key="choice.id" class="batch-result-config__field">
              <label><input type="checkbox" :checked="!!choice.entry" :disabled="!choice.entry && overrides.get(node.key)!.fields.length >= MAX_FIELDS" @change="toggleField(overrides.get(node.key)!.fields, choice)" />{{ choice.label }}</label>
              <label v-if="choice.entry && choice.available"><input v-model="choice.entry.required" type="checkbox" />{{ tr('每条必填', 'Required per record') }}</label>
            </div>
            <p v-if="!overrides.get(node.key)!.fields.length" role="alert">{{ tr('请选择至少一列，或选择“不填写结果”。', 'Select at least one column or choose “No results”.') }}</p>
          </template>
        </div>
        <div v-for="([key, entry], index) in unavailableHandlers" :key="key" class="batch-result-config__step">
          <p>{{ tr(`不可用的办理环节 ${index + 1}`, `Unavailable handler ${index + 1}`) }} · {{ entry.mode === 'none' ? tr('不填写结果', 'No results') : entry.fields.map(fieldLabel).join(' · ') }}</p>
          <button type="button" @click="removeOverride(key)">{{ tr('移除此环节覆盖', 'Remove this handler override') }}</button>
        </div>
        <button v-if="staleBinding" type="button" :disabled="invalidOverrides" @click="rebind">{{ tr('确认绑定到当前已发布版本', 'Bind reviewed overrides to the published version') }}</button>
        <button v-else-if="boundDefinition" type="button" @click="clearOverrides">{{ tr('清除所有环节覆盖', 'Clear all handler overrides') }}</button>
      </details>
      <p v-if="unavailableColumns" role="alert">{{ tr('部分结果列已删除或类型已变化。请取消选择标为不可用的列后再保存。', 'Some result columns were removed or changed type. Uncheck the unavailable columns before saving.') }}</p>
      <p v-if="publicationUnchecked" role="alert" data-testid="batch-config-publication">{{ tr('无法确认当前已发布版本，请刷新流程列表后再保存。', 'The current published version could not be confirmed. Refresh workflows before saving.') }}</p>
      <MtButton variant="primary" :disabled="saveBlocked" @click="save">{{ busy ? tr('保存中…', 'Saving…') : tr('保存配置', 'Save configuration') }}</MtButton>
    </fieldset>
    <p v-if="message" role="status">{{ message }}</p>
    <div v-if="config" class="batch-result-config__trial">
      <MtButton data-testid="batch-config-dry-run" :disabled="busy || loading || dirty || configurationBlocked || !selectedIds?.length || selectedIds.length > 20" @click="dryRunOpen = true">{{ tr('试跑选中记录', 'Rehearse selected records') }}</MtButton>
      <p>{{ dirty ? tr('当前配置有修改，请先保存后试跑。', 'Save your configuration changes before rehearsing.') : tr(`已选 ${selectedIds?.length ?? 0} 条。在表格中勾选 1–20 条记录，可预览分组、接收人和结果列，不会启动流程。`, `${selectedIds?.length ?? 0} selected. Select 1–20 records in the table to preview groups, recipients and result columns without starting a workflow.`) }}</p>
    </div>
    <p v-if="error" role="alert">{{ error }} <button :disabled="busy" @click="load">{{ tr('重新读取', 'Reload') }}</button></p>
  </details>
  <MetaBatchWorkflowDryRun v-if="dryRunOpen && config && !dirty && !configurationBlocked" :sheet-id="sheetId" :record-ids="selectedIds ?? []" :config="config" :client="client()" @close="dryRunOpen = false" />
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { multitableClient, type MultitableApiClient } from '../api/client'
import type { BatchConfigProposal, BatchResultConfig, BatchResultField } from '../api/batch-push'
import { useLocale } from '../../composables/useLocale'
import {
  bindingFieldProblems,
  missingProposalHandlerCount,
  parseBatchProposal,
  proposalFieldProblems,
  type WorkflowReviewNode,
} from '../utils/batch-config-reuse'
import MetaBatchConfigProposal from './MetaBatchConfigProposal.vue'
import MetaBatchWorkflowDryRun from './MetaBatchWorkflowDryRun.vue'
import { MtButton } from '../ui'

type HandlerOverride = { mode: 'custom' | 'none'; fields: BatchResultField[] }
type FieldChoice = { id: string; label: string; available: boolean; entry?: BatchResultField }

const MAX_FIELDS = 20
const MAX_OVERRIDES = 50
const props = defineProps<{ sheetId: string; fields: Array<{ id: string; name: string; type: string }>; client?: MultitableApiClient; selectedIds?: string[] }>()
const { isZh } = useLocale()
const tr = (zh: string, en: string) => isZh.value ? zh : en
const eligible = computed(() => props.fields.filter(field => ['string', 'longText', 'number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect'].includes(field.type)))
const eligibleById = computed(() => new Map(eligible.value.map(field => [field.id, field])))
const personFields = computed(() => props.fields.filter(field => field.type === 'person'))
const groupFields = computed(() => props.fields.filter(field => eligibleById.value.has(field.id) || field.type === 'person'))
const panel = ref<HTMLDetailsElement>()
const templates = ref<Array<{ id: string; name?: string }>>([])
const templateId = ref('')
const ownerFieldId = ref('')
const groupFieldIds = ref<string[]>([])
const supportsOwners = ref(false)
const templateChecking = ref(false)
const templateListLoading = ref(false)
const templateListError = ref('')
const templateError = ref('')
type PublishedHandler = { key: string; name: string; independent: boolean }
const published = ref<{ definitionId: string; handlers: PublishedHandler[] } | null>(null)
const independentSteps = computed(() => published.value?.handlers.filter(node => node.independent).map(node => node.name) ?? [])
let templateGeneration = 0

const config = ref<BatchResultConfig | null>(null)
const defaultFields = ref<BatchResultField[]>([])
const boundDefinition = ref<string | null>(null)
const overrides = ref(new Map<string, HandlerOverride>())
const proposalLoaded = ref(false)
const proposalAcknowledged = ref(false)
const proposalIdentitiesReady = ref(true)
const acknowledgedReviewKey = ref<string | null>(null)
const proposalLoadBlocked = ref(false)
const structureArmed = ref(false)
const proposalReview = ref<{
  status: 'loading' | 'ready' | 'unavailable'
  templateId: string
  definitionId: string | null
  nodes: WorkflowReviewNode[]
  differs: boolean
} | null>(null)
let reviewGeneration = 0
const dryRunOpen = ref(false)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const message = ref('')
let generation = 0
const client = () => props.client ?? multitableClient

const workflow = computed(() => ({
  templateId: templateId.value || null,
  ownerFieldId: ownerFieldId.value || null,
  groupFieldIds: [...groupFieldIds.value],
}))
function readOverrides(mapping: BatchResultConfig['handlerResults']) {
  return new Map<string, HandlerOverride>(Object.entries(mapping?.byNode ?? {}).map(([key, fields]) => [
    key, { mode: fields.length ? 'custom' : 'none', fields: fields.map(field => ({ ...field })) },
  ]))
}
function configKey(workflow: BatchResultConfig['workflow'], fields: BatchResultField[], definitionId: string | null, entries: Map<string, HandlerOverride>) {
  const byNode = [...entries].sort(([a], [b]) => a.localeCompare(b)).map(([key, { mode, fields }]) => [key, mode, fields.map(({ id, type, required }) => [id, type, required])])
  return JSON.stringify([workflow?.templateId || null, workflow?.ownerFieldId || null, workflow?.groupFieldIds ?? [],
    fields.map(({ id, type, required }) => [id, type, required]), definitionId, byNode])
}
const dirty = computed(() => {
  const current = config.value
  return !!current && configKey(current.workflow, current.fields, current.handlerResults?.definitionId ?? null, readOverrides(current.handlerResults))
    !== configKey(workflow.value, defaultFields.value, boundDefinition.value, overrides.value)
})
const missingGroups = computed(() => config.value?.workflow?.groupFieldIds?.some(id => !groupFields.value.some(field => field.id === id)))
const staleBinding = computed(() => boundDefinition.value !== null && boundDefinition.value !== published.value?.definitionId)
const unavailableHandlers = computed(() => {
  const keys = new Set(published.value?.handlers.map(node => node.key))
  return [...overrides.value].filter(([key]) => !keys.has(key))
})
function available(field: BatchResultField) { return eligibleById.value.get(field.id)?.type === field.type }
const unavailableColumns = computed(() => defaultFields.value.some(field => !available(field))
  || [...overrides.value.values()].some(entry => entry.fields.some(field => !available(field))))
const invalidOverrides = computed(() => overrides.value.size > MAX_OVERRIDES || !!unavailableHandlers.value.length
  || [...overrides.value.values()].some(({ mode, fields }) => mode === 'custom'
    && (!fields.length || fields.length > MAX_FIELDS || fields.some(field => !available(field)))))
const parsedProposal = computed(() => parseBatchProposal(config.value?.proposal))
const readyProposal = computed(() => parsedProposal.value.state === 'ready' ? parsedProposal.value.proposal : null)
const proposalInvalid = computed(() => parsedProposal.value.state === 'invalid')
const shownProposalReview = computed(() => {
  const review = proposalReview.value
  if (!review) return null
  // Before load, the preview may describe the proposal's own template.
  if (!proposalLoaded.value) return review
  const template = templateId.value.trim()
  const definitionId = published.value?.definitionId ?? null
  if (review.templateId !== template) {
    return { status: 'loading' as const, templateId: template, definitionId: null, nodes: [], differs: false }
  }
  if (review.status === 'ready' && (!definitionId || review.definitionId !== definitionId)) {
    return { ...review, status: 'loading' as const, nodes: [], definitionId: null, differs: false }
  }
  return review
})
const proposalPublication = computed(() => shownProposalReview.value?.status ?? 'loading')
const proposalDiffers = computed(() => shownProposalReview.value?.differs === true)
const proposalNodes = computed(() => shownProposalReview.value?.status === 'ready' ? shownProposalReview.value.nodes : [])
function namedFieldProblems(problems: Array<{ id: string; problem: 'missing' | 'type' }>) {
  return problems.map((problem) => ({
    ...problem,
    name: props.fields.find((field) => field.id === problem.id)?.name?.trim()
      || tr('未出现在当前表中的列', 'Column not on this table'),
  }))
}
const originalFieldProblems = computed(() => {
  const proposal = readyProposal.value
  return proposal ? proposalFieldProblems(proposal, props.fields) : []
})
const draftFieldProblems = computed(() => bindingFieldProblems({
  fields: defaultFields.value,
  groupFieldIds: groupFieldIds.value,
  ownerFieldId: ownerFieldId.value || null,
  handlerFields: [...overrides.value.values()].flatMap((entry) => entry.fields),
}, props.fields))
const unavailableGroupIds = computed(() => groupFieldIds.value.filter((id) => !groupFields.value.some((field) => field.id === id)))
const proposalFieldRows = computed(() => namedFieldProblems(proposalLoaded.value ? draftFieldProblems.value : originalFieldProblems.value))
const proposalAdvisoryRows = computed(() => proposalLoaded.value ? namedFieldProblems(originalFieldProblems.value) : [])
const proposalFieldBlocked = computed(() => proposalLoaded.value && draftFieldProblems.value.length > 0)
const missingHandlerCount = computed(() => {
  const proposal = readyProposal.value
  const review = shownProposalReview.value
  if (!proposal || review?.status !== 'ready') return 0
  return missingProposalHandlerCount(proposal, review.nodes.filter((node) => node.type === 'handler').map((node) => node.key ?? ''))
})
const proposalReviewCurrent = computed(() => {
  const review = proposalReview.value
  const definitionId = published.value?.definitionId ?? null
  if (!proposalLoaded.value || !review || review.status !== 'ready' || !review.definitionId || !definitionId) return false
  return review.templateId === templateId.value.trim() && review.definitionId === definitionId
})
const proposalAckValid = computed(() => {
  const review = proposalReview.value
  return proposalAcknowledged.value && proposalReviewCurrent.value && !!review?.definitionId
    && acknowledgedReviewKey.value === `${review.templateId}\0${review.definitionId}`
})
const proposalNeedsReview = computed(() => parsedProposal.value.state === 'ready' && !proposalAckValid.value)
const publicationUnchecked = computed(() => !!templateId.value && !templateChecking.value && !published.value?.definitionId)
// The server refuses this too, when saving and when sending. Per-step columns are covered by unavailableHandlers.
const handlerMissing = computed(() => !!templateId.value && !!published.value && !published.value.handlers.length && defaultFields.value.length > 0)
const configurationBlocked = computed(() => templateChecking.value || !!templateError.value || publicationUnchecked.value || handlerMissing.value
  || (!!ownerFieldId.value && !supportsOwners.value)
  || staleBinding.value || invalidOverrides.value || unavailableColumns.value || defaultFields.value.length > MAX_FIELDS
  || proposalFieldBlocked.value)
const saveBlocked = computed(() => configurationBlocked.value || proposalNeedsReview.value || proposalInvalid.value
  || (parsedProposal.value.state === 'ready' && !proposalIdentitiesReady.value))

watch(() => JSON.stringify([props.sheetId, props.selectedIds, config.value?.version, dirty.value, configurationBlocked.value]), () => { dryRunOpen.value = false })

function fieldLabel(field: BatchResultField) {
  const current = props.fields.find(item => item.id === field.id)
  if (!current) return tr('列已不可用', 'Unavailable column')
  return available(field) ? current.name : tr(`${current.name}（不可用）`, `${current.name} (unavailable)`)
}
function fieldChoices(fields: BatchResultField[]): FieldChoice[] {
  const byId = new Map(fields.map(field => [field.id, field]))
  return [
    ...eligible.value.filter(field => !byId.has(field.id) || available(byId.get(field.id)!))
      .map(field => ({ id: field.id, label: field.name, available: true, entry: byId.get(field.id) })),
    ...fields.filter(field => !available(field)).map(field => ({
      id: field.id, label: fieldLabel(field), available: false, entry: field,
    })),
  ]
}
function toggleField(fields: BatchResultField[], choice: FieldChoice) {
  const index = fields.findIndex(field => field.id === choice.id)
  if (index >= 0) fields.splice(index, 1)
  else {
    const field = eligibleById.value.get(choice.id)
    if (field && fields.length < MAX_FIELDS) fields.push({ id: field.id, type: field.type, required: false })
  }
}
function clearOverrides() {
  boundDefinition.value = null
  overrides.value.clear()
}
function removeOverride(key: string) {
  overrides.value.delete(key)
  if (!overrides.value.size) clearOverrides()
}
function setMode(key: string, event: Event) {
  const mode = (event.target as HTMLSelectElement).value
  if (mode === (overrides.value.get(key)?.mode ?? 'inherit')) return
  if (mode === 'inherit') removeOverride(key)
  else if (published.value && (mode === 'custom' || mode === 'none') && (overrides.value.has(key) || overrides.value.size < MAX_OVERRIDES)) {
    if (boundDefinition.value === null) boundDefinition.value = published.value.definitionId
    overrides.value.set(key, { mode, fields: [] })
  }
}
function rebind() {
  if (published.value && !invalidOverrides.value) boundDefinition.value = published.value.definitionId
}
function onToggle(event: Event) {
  if (event.target === panel.value && panel.value?.open && !config.value && !loading.value) void load()
}
function ownerChanged(event?: Event) {
  const target = event?.target
  if (target instanceof HTMLSelectElement) ownerFieldId.value = target.value
  if (ownerFieldId.value && !groupFieldIds.value.includes(ownerFieldId.value)) groupFieldIds.value = [ownerFieldId.value, ...groupFieldIds.value].slice(0, 3)
}
function apiError(reason: unknown, fallback: string) {
  return reason instanceof Error && reason.name === 'MultitableApiError' && reason.message ? reason.message : fallback
}
function reviewNodes(result: { template?: { approvalGraph?: { nodes?: WorkflowReviewNode[] } } } | null): WorkflowReviewNode[] {
  return Array.isArray(result?.template?.approvalGraph?.nodes) ? result.template.approvalGraph.nodes : []
}
function publishedHandlers(nodes: readonly WorkflowReviewNode[]): PublishedHandler[] {
  const handlers: PublishedHandler[] = []
  const seen = new Set<string>()
  for (const node of nodes) {
    if (node?.type !== 'handler') continue
    const key = typeof node.key === 'string' ? node.key.trim() : ''
    if (!key || seen.has(key)) continue
    seen.add(key)
    const name = typeof node.name === 'string' ? node.name.trim() : ''
    handlers.push({ key, name: name || tr('未命名办理环节', 'Untitled handler'), independent: node.config?.handlerWorkMode === 'independent' })
  }
  return handlers
}
function reviewDefinition(result: { definitionId?: unknown } | null): string | null {
  return typeof result?.definitionId === 'string' && result.definitionId ? result.definitionId : null
}
function reviewIdentity(template: string, definitionId: string | null): string {
  return `${template}\0${definitionId ?? ''}`
}
function clearProposalAcknowledgement() {
  proposalAcknowledged.value = false
  acknowledgedReviewKey.value = null
}
function onIdentitiesReady(ready: boolean) {
  proposalIdentitiesReady.value = ready
  if (!ready) clearProposalAcknowledgement()
}
function acknowledgeProposal(checked: boolean) {
  if (!checked) {
    clearProposalAcknowledgement()
    return
  }
  if (!proposalIdentitiesReady.value) return
  const review = proposalReview.value
  const definitionId = published.value?.definitionId ?? null
  if (!proposalReviewCurrent.value || !review?.definitionId || review.definitionId !== definitionId) return
  acknowledgedReviewKey.value = reviewIdentity(review.templateId, review.definitionId)
  proposalAcknowledged.value = true
}
function writeLoadedReview(template: string, result: { definitionId?: unknown; template?: { approvalGraph?: { nodes?: WorkflowReviewNode[] } } } | null, failed = false) {
  if (!proposalLoaded.value || !readyProposal.value || templateId.value.trim() !== template) return
  const proposal = readyProposal.value
  const definitionId = failed ? null : reviewDefinition(result)
  const nodes = definitionId ? reviewNodes(result) : []
  proposalReview.value = {
    status: definitionId ? 'ready' : 'unavailable',
    templateId: template,
    definitionId,
    nodes,
    differs: !definitionId || proposal.definitionId !== definitionId,
  }
  if (!definitionId || acknowledgedReviewKey.value !== reviewIdentity(template, definitionId)) clearProposalAcknowledgement()
}
function templateChosenBy(event?: Event): string {
  const target = event?.target
  if (target instanceof HTMLSelectElement) return target.value.trim()
  return templateId.value.trim()
}
async function checkTemplate(event?: Event) {
  const chosen = templateChosenBy(event)
  if (chosen !== templateId.value) templateId.value = chosen
  const own = ++templateGeneration
  const sheetAtCheck = props.sheetId
  const templateAtCheck = chosen
  supportsOwners.value = false
  published.value = null
  templateError.value = ''
  templateChecking.value = !!templateAtCheck
  if (proposalLoaded.value && readyProposal.value) {
    // A new check is a new publication. Drop the previous acknowledgement immediately.
    clearProposalAcknowledgement()
    proposalReview.value = { status: 'loading', templateId: templateAtCheck, definitionId: null, nodes: [], differs: false }
  }
  if (!templateAtCheck) {
    if (proposalLoaded.value) writeLoadedReview('', null, true)
    return
  }
  try {
    const result = await client().getBatchWorkflowTemplate(props.sheetId, templateAtCheck)
    if (own !== templateGeneration || props.sheetId !== sheetAtCheck || templateId.value.trim() !== templateAtCheck) return
    supportsOwners.value = result.supportsOwners
    const definitionId = reviewDefinition(result)
    const nodes = reviewNodes(result)
    if (definitionId) published.value = { definitionId, handlers: publishedHandlers(nodes) }
    writeLoadedReview(templateAtCheck, result)
  } catch (reason) {
    if (own !== templateGeneration || props.sheetId !== sheetAtCheck || templateId.value.trim() !== templateAtCheck) return
    templateError.value = apiError(reason, tr('无法读取已发布流程，请核对权限后重试。', 'Unable to read the published workflow. Check access and retry.'))
    writeLoadedReview(templateAtCheck, null, true)
  } finally {
    if (own === templateGeneration && props.sheetId === sheetAtCheck && templateId.value.trim() === templateAtCheck) templateChecking.value = false
  }
}
function resetProposalFormState() {
  proposalLoaded.value = false
  proposalIdentitiesReady.value = true
  clearProposalAcknowledgement()
  proposalLoadBlocked.value = false
  structureArmed.value = false
}
function applyWorkflow(workflow: BatchResultConfig['workflow'], fields: BatchResultField[], mapping: BatchResultConfig['handlerResults']) {
  defaultFields.value = fields.map(field => ({ ...field }))
  overrides.value = readOverrides(mapping)
  boundDefinition.value = mapping?.definitionId ?? null
  templateId.value = workflow?.templateId ?? ''
  const owner = workflow?.ownerFieldId
  ownerFieldId.value = typeof owner === 'string' ? owner : ''
  groupFieldIds.value = (workflow?.groupFieldIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0)
}
function applyConfig(result: BatchResultConfig) {
  config.value = result
  resetProposalFormState()
  proposalReview.value = result.proposal ? { status: 'loading', templateId: '', definitionId: null, nodes: [], differs: false } : null
  applyWorkflow(result.workflow, result.fields, result.handlerResults)
}
function applyProposal(proposal: BatchConfigProposal) {
  applyWorkflow(proposal.workflow, proposal.fields, proposal.handlerResults)
  proposalLoaded.value = true
  proposalAcknowledged.value = false
  proposalLoadBlocked.value = false
}
function loadProposalIntoForm() {
  const proposal = readyProposal.value
  if (!proposal || busy.value || loading.value) return
  if (dirty.value) {
    proposalLoadBlocked.value = true
    return
  }
  applyProposal(proposal)
  void checkTemplate()
}
async function refreshProposalReview(own = generation) {
  const proposal = readyProposal.value
  const sheetAtReview = props.sheetId
  const reviewOwn = ++reviewGeneration
  if (!proposal || own !== generation) {
    if (own === generation && !proposal) proposalReview.value = null
    return
  }
  // After load, the form's checked publication is the only review that can be acknowledged.
  if (proposalLoaded.value) return
  const template = proposal.workflow.templateId?.trim() || ''
  if (!template) {
    proposalReview.value = { status: 'unavailable', templateId: '', definitionId: null, nodes: [], differs: true }
    return
  }
  proposalReview.value = { status: 'loading', templateId: template, definitionId: null, nodes: [], differs: false }
  try {
    const result = await client().getBatchWorkflowTemplate(sheetAtReview, template)
    if (reviewOwn !== reviewGeneration || own !== generation || props.sheetId !== sheetAtReview || proposalLoaded.value || readyProposal.value !== proposal) return
    const definitionId = reviewDefinition(result)
    proposalReview.value = {
      status: definitionId ? 'ready' : 'unavailable',
      templateId: template,
      definitionId,
      nodes: definitionId ? reviewNodes(result) : [],
      differs: !definitionId || proposal.definitionId !== definitionId,
    }
  } catch {
    if (reviewOwn !== reviewGeneration || own !== generation || props.sheetId !== sheetAtReview || proposalLoaded.value) return
    proposalReview.value = { status: 'unavailable', templateId: template, definitionId: null, nodes: [], differs: true }
  }
}
async function loadTemplates(own: number) {
  templateListError.value = ''
  templateListLoading.value = true
  try {
    const list = await client().listApprovalTemplates({ status: 'published', pageSize: 200 })
    if (own === generation) templates.value = list.data
  } catch (reason) {
    if (own === generation) templateListError.value = apiError(reason, tr('流程列表读取失败，请刷新流程列表重试。', 'Could not load workflows. Refresh workflows to retry.'))
  } finally {
    if (own === generation) templateListLoading.value = false
  }
}
async function refreshTemplates() {
  if (busy.value || loading.value || templateListLoading.value || templateChecking.value) return
  await Promise.all([loadTemplates(generation), checkTemplate(), refreshProposalReview(generation)])
}
async function load() {
  const own = ++generation
  const sheetAtLoad = props.sheetId
  loading.value = true
  config.value = null
  resetProposalFormState()
  proposalReview.value = null
  error.value = ''
  message.value = ''
  try {
    const result = await client().getBatchResultConfig(sheetAtLoad)
    if (own !== generation || props.sheetId !== sheetAtLoad) return
    applyConfig(result)
    await Promise.all([loadTemplates(own), checkTemplate(), refreshProposalReview(own)])
  } catch (reason) {
    if (own === generation && props.sheetId === sheetAtLoad) error.value = apiError(reason, tr('无法读取配置，请核对自动化管理权限。', 'Unable to read configuration. Check automation access.'))
  } finally {
    if (own === generation && props.sheetId === sheetAtLoad) loading.value = false
  }
}
const saveFields = (fields: BatchResultField[]) => fields.map(({ id, required }) => ({ id, required }))
function currentHandlerResults() {
  const loadedHandlers = proposalLoaded.value ? readyProposal.value?.handlerResults : undefined
  const storedHandlers = config.value?.handlerResults ?? loadedHandlers
  return boundDefinition.value === null ? (storedHandlers ? null : undefined) : {
    definitionId: boundDefinition.value,
    byNode: Object.fromEntries([...overrides.value].map(([key, entry]) => [key, saveFields(entry.fields)])),
  }
}
function acceptedReviewedDefinition(): string | null {
  if (!proposalAckValid.value) return null
  const review = proposalReview.value
  const definitionId = published.value?.definitionId ?? null
  const template = templateId.value.trim()
  if (!review?.definitionId || review.status !== 'ready' || review.templateId !== template || review.definitionId !== definitionId) return null
  return review.definitionId
}
async function save() {
  if (!config.value || busy.value || loading.value || saveBlocked.value) return
  const reviewedDefinition = parsedProposal.value.state === 'ready' ? acceptedReviewedDefinition() : null
  if (parsedProposal.value.state === 'ready' && (!reviewedDefinition || !proposalIdentitiesReady.value)) return
  const own = generation
  const sheetAtSave = props.sheetId
  busy.value = true
  error.value = ''
  message.value = ''
  const handlerResults = currentHandlerResults()
  const publishedDefinition = templateId.value && published.value?.definitionId ? published.value.definitionId : undefined
  const definitionId = parsedProposal.value.state === 'ready' ? reviewedDefinition ?? undefined : publishedDefinition
  try {
    const result = await client().saveBatchResultConfig(sheetAtSave, {
      version: config.value.version,
      fields: saveFields(defaultFields.value),
      workflow: workflow.value,
      ...(handlerResults !== undefined ? { handlerResults } : {}),
      ...(definitionId !== undefined ? { definitionId } : {}),
    })
    if (own !== generation || props.sheetId !== sheetAtSave) return
    applyConfig(result)
    message.value = tr('已保存，将用于之后下推的批次。', 'Saved for future batches.')
    await refreshProposalReview(own)
  } catch (reason) {
    if (own !== generation || props.sheetId !== sheetAtSave) return
    error.value = apiError(reason, tr('保存失败，请核对当前配置后重试。', 'Save failed. Check the current configuration and retry.'))
    if (reason instanceof Error && 'code' in reason && reason.code === 'BATCH_HANDLER_CONFIG_CHANGED') {
      await checkTemplate()
    }
  } finally {
    if (own === generation && props.sheetId === sheetAtSave) busy.value = false
  }
}
async function saveStructure() {
  if (!config.value || busy.value || loading.value) return
  if (dirty.value && !structureArmed.value) {
    structureArmed.value = true
    return
  }
  const own = generation
  const sheetAtSave = props.sheetId
  busy.value = true
  error.value = ''
  message.value = ''
  try {
    const result = await client().saveBatchResultConfig(sheetAtSave, {
      version: config.value.version,
      fields: [],
      workflow: { templateId: null, ownerFieldId: null, groupFieldIds: [] },
      handlerResults: null,
    })
    if (own !== generation || props.sheetId !== sheetAtSave) return
    applyConfig(result)
    message.value = tr('已只保留表结构。', 'Only the table structure remains.')
  } catch (reason) {
    if (own !== generation || props.sheetId !== sheetAtSave) return
    error.value = apiError(reason, tr('未能清除待审方案，请重试。', 'The pending proposal was not cleared. Try again.'))
  } finally {
    if (own === generation && props.sheetId === sheetAtSave) busy.value = false
  }
}
watch(dirty, changed => { if (changed) message.value = '' })
watch(templateId, (next, previous) => {
  if (next === previous || !proposalLoaded.value || !readyProposal.value) return
  clearProposalAcknowledgement()
  proposalReview.value = { status: 'loading', templateId: next.trim(), definitionId: null, nodes: [], differs: false }
})
watch(() => props.sheetId, () => {
  ++generation
  ++templateGeneration
  config.value = null
  published.value = null
  templates.value = []
  templateListLoading.value = false
  templateChecking.value = false
  templateError.value = ''
  loading.value = false
  busy.value = false
  error.value = ''
  message.value = ''
  resetProposalFormState()
  proposalReview.value = null
  if (panel.value?.open) void load()
})
onBeforeUnmount(() => { ++generation; ++templateGeneration })
</script>
<style scoped>
.batch-result-config { margin-bottom: 16px; padding: 12px; border: 1px solid var(--el-border-color); border-radius: 8px; }
summary { cursor: pointer; font-weight: 600; }p { font-size: 13px; line-height: 1.6; }fieldset { border: 0; padding: 0; }.batch-result-config__field { display: flex; justify-content: space-between; gap: 12px; padding-block: 5px; }label { display: flex; align-items: center; gap: 6px; }
.batch-result-config__label { display: grid; gap: 6px; margin-block: 12px; }select { min-width: 0; width: 100%; padding: 7px; }.batch-result-config__groups { display: flex; flex-wrap: wrap; gap: 10px; }h5 { margin-block: 16px 8px; }
.batch-result-config__advanced { margin-block: 16px; }
.batch-result-config__step { border-top: 1px solid var(--el-border-color); padding-bottom: 8px; }
.batch-result-config__trial { margin-top: 16px; padding-top: 16px; border-top: 1px solid var(--el-border-color); }
select { min-height: 36px; border: 1px solid var(--el-border-color); border-radius: 6px; background: var(--el-bg-color); color: var(--el-text-color-primary); }
button:not(.mt-button) { min-height: 32px; padding: 6px 10px; border: 1px solid var(--el-border-color); border-radius: 6px; color: var(--el-text-color-regular); background: var(--el-bg-color); cursor: pointer; }
button:not(.mt-button):disabled { cursor: not-allowed; opacity: .6; }
button:focus-visible, select:focus-visible { outline: 2px solid var(--el-color-primary); outline-offset: 2px; }
</style>
