<template>
  <details ref="panel" class="batch-result-config" @toggle="onToggle">
    <summary>{{ tr('批次下推与办理设置', 'Batch workflow settings') }}</summary>
    <p>{{ tr('勾选办理人需要填写的列。保存结果时直接回写来源表，全部记录保存后才能完成办理；留空则不要求逐条填写。配置仅用于之后下推的批次。', 'Choose columns for handlers to fill. Saving writes to the source table; every record must be saved before completing the step. Leave empty to disable. Changes apply to future batches only.') }}</p>
    <p v-if="loading" role="status">{{ tr('正在读取…', 'Loading…') }}</p>
    <fieldset v-if="config" :disabled="busy || loading">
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
      <p v-if="ownerFieldId">{{ tr('将按该负责人列分组；同组多位负责人共同办理。下推前可继续勾选需要发送的组。', 'Groups use this owner column. Multiple owners handle a group together. You can select which groups to send.') }}</p>
      <p v-if="ownerFieldId && !templateChecking && !supportsOwners" role="alert">{{ tr('请选择支持“来自批次负责人”的已启用流程，或通过上方入口新建。', 'Select a published workflow supporting batch owners, or create one above.') }}</p>
      <p>{{ tr('默认分组（可选，最多 3 列；留空则选中的记录合为一批）', 'Default grouping (optional, up to 3 columns; empty means one batch)') }}</p>
      <div class="batch-result-config__groups"><label v-for="field in groupFields" :key="field.id"><input v-model="groupFieldIds" type="checkbox" :value="field.id" :disabled="field.id === ownerFieldId || (!groupFieldIds.includes(field.id) && groupFieldIds.length >= 3)" />{{ field.name }}</label></div>
      <h5>{{ tr('默认结果回写列（最多 20 列）', 'Default writeback columns (up to 20)') }}</h5>
      <div v-for="choice in fieldChoices(defaultFields)" :key="choice.id" class="batch-result-config__field">
        <label><input type="checkbox" :checked="!!choice.entry" :disabled="!choice.entry && defaultFields.length >= MAX_FIELDS" @change="toggleField(defaultFields, choice)" />{{ choice.label }}</label>
        <label v-if="choice.entry && choice.available"><input v-model="choice.entry.required" type="checkbox" />{{ tr('每条必填', 'Required per record') }}</label>
      </div>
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
            <select :value="overrides.get(node.key)?.mode ?? 'inherit'" @change="setMode(node.key, $event)">
              <option value="inherit">{{ tr('使用默认列', 'Use default columns') }}</option>
              <option value="custom" :disabled="!overrides.has(node.key) && overrides.size >= MAX_OVERRIDES">{{ tr('自定义结果列', 'Custom columns') }}</option>
              <option value="none" :disabled="!overrides.has(node.key) && overrides.size >= MAX_OVERRIDES">{{ tr('不填写结果', 'No results') }}</option>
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
      <MtButton variant="primary" :disabled="configurationBlocked" @click="save">{{ busy ? tr('保存中…', 'Saving…') : tr('保存配置', 'Save configuration') }}</MtButton>
    </fieldset>
    <p v-if="message" role="status">{{ message }}</p>
    <div v-if="config" class="batch-result-config__trial">
      <MtButton data-testid="batch-config-dry-run" :disabled="busy || loading || dirty || configurationBlocked || !selectedIds?.length || selectedIds.length > 20" @click="dryRunOpen = true">{{ tr('试跑选中记录', 'Rehearse selected records') }}</MtButton>
      <p>{{ dirty ? tr('当前配置有修改，请先保存后试跑。', 'Save your configuration changes before rehearsing.') : tr(`已选 ${selectedIds?.length ?? 0} 条。在表格中勾选 1–20 条记录，可预览分组、接收人和回写列；不会启动流程。`, `${selectedIds?.length ?? 0} selected. Select 1–20 records in the table to preview groups, recipients and writeback columns without starting a workflow.`) }}</p>
    </div>
    <p v-if="error" role="alert">{{ error }} <button :disabled="busy" @click="load">{{ tr('重新读取', 'Reload') }}</button></p>
  </details>
  <MetaBatchWorkflowDryRun v-if="dryRunOpen && config && !dirty && !configurationBlocked" :sheet-id="sheetId" :record-ids="selectedIds ?? []" :config="config" :client="client()" @close="dryRunOpen = false" />
</template>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { multitableClient, type MultitableApiClient } from '../api/client'
import type { BatchResultConfig, BatchResultField } from '../api/batch-push'
import { useLocale } from '../../composables/useLocale'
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
const published = ref<{ definitionId: string; handlers: Array<{ key: string; name: string }> } | null>(null)
let templateGeneration = 0

const config = ref<BatchResultConfig | null>(null)
const defaultFields = ref<BatchResultField[]>([])
const boundDefinition = ref<string | null>(null)
const overrides = ref(new Map<string, HandlerOverride>())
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
const configurationBlocked = computed(() => templateChecking.value || !!templateError.value
  || (!!ownerFieldId.value && !supportsOwners.value)
  || staleBinding.value || invalidOverrides.value || unavailableColumns.value || defaultFields.value.length > MAX_FIELDS)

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
function ownerChanged() {
  if (ownerFieldId.value && !groupFieldIds.value.includes(ownerFieldId.value)) groupFieldIds.value = [ownerFieldId.value, ...groupFieldIds.value].slice(0, 3)
}
function apiError(reason: unknown, fallback: string) {
  return reason instanceof Error && reason.name === 'MultitableApiError' && reason.message ? reason.message : fallback
}
async function checkTemplate() {
  const own = ++templateGeneration
  supportsOwners.value = false
  published.value = null
  templateError.value = ''
  templateChecking.value = !!templateId.value
  if (!templateId.value) return
  try {
    const result = await client().getBatchWorkflowTemplate(props.sheetId, templateId.value)
    if (own !== templateGeneration) return
    supportsOwners.value = result.supportsOwners
    if (result.definitionId && Array.isArray(result.template?.approvalGraph?.nodes)) {
      published.value = { definitionId: result.definitionId, handlers: result.template.approvalGraph.nodes.filter(node => node.type === 'handler') }
    }
  } catch (reason) {
    if (own === templateGeneration) templateError.value = apiError(reason, tr('无法读取已发布流程，请核对权限后重试。', 'Unable to read the published workflow. Check access and retry.'))
  } finally {
    if (own === templateGeneration) templateChecking.value = false
  }
}
function applyConfig(result: BatchResultConfig) {
  config.value = result
  defaultFields.value = result.fields.map(field => ({ ...field }))
  overrides.value = readOverrides(result.handlerResults)
  boundDefinition.value = result.handlerResults?.definitionId ?? null
  templateId.value = result.workflow?.templateId ?? ''
  ownerFieldId.value = personFields.value.some(field => field.id === result.workflow?.ownerFieldId) ? result.workflow!.ownerFieldId! : ''
  groupFieldIds.value = (result.workflow?.groupFieldIds ?? []).filter(id => groupFields.value.some(field => field.id === id))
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
  await Promise.all([loadTemplates(generation), checkTemplate()])
}
async function load() {
  const own = ++generation
  loading.value = true
  config.value = null
  error.value = ''
  message.value = ''
  try {
    const result = await client().getBatchResultConfig(props.sheetId)
    if (own !== generation) return
    applyConfig(result)
    await Promise.all([loadTemplates(own), checkTemplate()])
  } catch (reason) {
    if (own === generation) error.value = apiError(reason, tr('无法读取配置，请核对自动化管理权限。', 'Unable to read configuration. Check automation access.'))
  } finally {
    if (own === generation) loading.value = false
  }
}
const saveFields = (fields: BatchResultField[]) => fields.map(({ id, required }) => ({ id, required }))
async function save() {
  if (!config.value || busy.value || loading.value || configurationBlocked.value) return
  const own = generation
  busy.value = true
  error.value = ''
  message.value = ''
  const handlerResults = boundDefinition.value === null ? (config.value.handlerResults ? null : undefined) : {
    definitionId: boundDefinition.value,
    byNode: Object.fromEntries([...overrides.value].map(([key, entry]) => [key, saveFields(entry.fields)])),
  }
  try {
    const result = await client().saveBatchResultConfig(props.sheetId, {
      version: config.value.version,
      fields: saveFields(defaultFields.value),
      workflow: workflow.value,
      ...(handlerResults !== undefined ? { handlerResults } : {}),
    })
    if (own !== generation) return
    applyConfig(result)
    message.value = tr('已保存，将用于之后下推的批次。', 'Saved for future batches.')
  } catch (reason) {
    if (own !== generation) return
    error.value = apiError(reason, tr('保存失败，请核对当前配置后重试。', 'Save failed. Check the current configuration and retry.'))
    if (reason instanceof Error && 'code' in reason && reason.code === 'BATCH_HANDLER_CONFIG_CHANGED') {
      await checkTemplate()
    }
  } finally {
    if (own === generation) busy.value = false
  }
}
watch(dirty, changed => { if (changed) message.value = '' })
watch(() => props.sheetId, () => {
  ++generation
  ++templateGeneration
  config.value = null
  published.value = null
  templates.value = []
  templateListLoading.value = false
  loading.value = false
  busy.value = false
  error.value = ''
  message.value = ''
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
