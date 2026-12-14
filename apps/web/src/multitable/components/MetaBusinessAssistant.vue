<template>
  <AssistantLauncher
    v-if="capability?.enabled || capability?.canManage"
    ref="assistantTrigger"
    :label="tr(...assistantBrand.launcher)"
    data-action="open-business-assistant"
    :aria-expanded="open"
    :disabled="writing"
    :aria-controls="panelId"
    @click="toggle"
  />
  <AssistantSidePanel
    v-if="open"
    :id="panelId"
    :title="tr(...assistantBrand.name)"
    :scope="scopeLabel"
    :close-label="tr('关闭', 'Close')"
    :close-disabled="writing"
    :return-focus="assistantTrigger?.button"
    :busy="busy !== null"
    data-testid="business-assistant"
    @close="close"
  >
    <div class="assistant">
      <p v-if="busy" class="assistant__notice" role="status">{{ busyLabel }}</p>
      <p v-if="error" class="assistant__error" role="alert">{{ error }}</p>
      <MtButton v-if="error && !capability" class="assistant__retry" size="sm" :disabled="busy !== null" @click="checkAccess">
        {{ tr('重新检查助手权限', 'Check assistant access again') }}
      </MtButton>
      <form v-if="capability?.enabled" class="assistant__question" @submit.prevent="submitQuestion">
        <label :for="questionId">{{ tr('你想做什么？', 'What would you like to do?') }}</label>
        <div class="assistant__question-row">
          <input
            :id="questionId"
            v-model="question"
            maxlength="500"
            :placeholder="followUpView ? tr('其中哪些已经逾期？', 'Which of these are overdue?') : countPrompt"
            :disabled="busy !== null"
            data-testid="assistant-question"
          >
          <MtButton type="submit" variant="primary" :disabled="!question.trim() || busy !== null">
            {{ tr('发送', 'Send') }}
          </MtButton>
        </div>
        <div class="assistant__actions">
          <template v-if="followUpView">
            <MtButton
              v-for="filter in followUpShortcuts"
              :key="filter"
              size="sm"
              variant="plain"
              :disabled="busy !== null"
              @click="ask(filterName(filter))"
            >{{ filterName(filter) }}</MtButton>
          </template>
          <MtButton v-if="canReadView" size="sm" variant="plain" :disabled="busy !== null" @click="ask(countPrompt)">
            {{ tr('统计当前视图记录', 'Count current view records') }}
          </MtButton>
          <MtButton v-if="canReadView" size="sm" variant="plain" :disabled="busy !== null" @click="ask(aiFieldsPrompt)">
            {{ aiFieldsPrompt }}
          </MtButton>
          <MtButton
            v-if="canConfigureSummary"
            size="sm"
            variant="plain"
            :disabled="busy !== null"
            data-testid="assistant-configure-summary"
            @click="ask(summaryPrompt)"
          >{{ summaryPrompt }}</MtButton>
          <MtButton v-if="canDraftTable" size="sm" variant="plain" :disabled="busy !== null" @click="ask(tablePrompt)">
            {{ tr('新建空表', 'Create a blank table') }}
          </MtButton>
          <MtButton v-if="canDraftTable && !followUpView" size="sm" :disabled="busy !== null" @click="ask(procurementTablePrompt)">
            {{ procurementTablePrompt }}
          </MtButton>
        </div>
        <p v-if="followUpView && followUpPanel?.selected" class="assistant__notice" data-testid="assistant-follow-up-context">
          {{ tr('当前跟进范围', 'Current follow-up filter') }} · {{ filterName(followUpPanel.selected) }}
          <MtButton v-if="followUpPanel.selected !== 'all'" size="sm" :disabled="busy !== null" @click="ask(filterName('all'))">
            {{ tr('查看全部', 'Show all') }}
          </MtButton>
        </p>
      </form>
      <p v-else-if="capability && !busy" class="assistant__notice" role="status">
        {{ capability.mode === 'disabled' ? tr('本表已禁用小千。', 'Qian is disabled for this table.') : tr('当前部署未启用小千。', 'Qian is disabled for this deployment.') }}
      </p>

      <div
        v-if="output.kind === 'followUp' && followUpAnswer"
        class="assistant__output"
        role="status"
        data-testid="assistant-follow-up-result"
        :data-format="output.format"
      >
        <strong>
          {{ filterName(output.filter) }} · {{ tr(`${followUpAnswer.count} 项`, `${followUpAnswer.count} ${followUpAnswer.count === 1 ? 'item' : 'items'}`) }}
        </strong>
        <template v-if="output.format !== 'count' && followUpAnswer.count">
          <ul class="assistant__items">
            <li v-for="(item, index) in followUpAnswer.rows" :key="index">
              {{ item.label || tr(`跟进事项 ${index + 1}`, `Follow-up item ${index + 1}`) }}
              <span v-if="output.format === 'owners' && item.owner !== undefined">
                · {{ item.owner || tr('未指定负责人', 'Unassigned') }}
              </span>
              <span v-else-if="output.format === 'list' && item.dueDate"> · {{ item.dueDate }}</span>
            </li>
          </ul>
          <p v-if="followUpAnswer.count > followUpAnswer.rows.length" class="assistant__notice">
            {{ tr('这里只列出前 5 项，完整结果见跟进表。', 'Showing the first 5 items. See the table for the full list.') }}
          </p>
        </template>
        <p v-if="!followUpAnswer.count">{{ tr('当前范围没有符合条件的事项。', 'No items match this filter.') }}</p>
        <div v-else class="assistant__actions">
          <MtButton size="sm" :disabled="busy !== null" @click="ask(output.format === 'count' ? tr('列出来', 'List them') : tr('还有几条', 'How many are left'))">
            {{ output.format === 'count' ? tr('列出来', 'List them') : tr('还有几条？', 'How many are left?') }}
          </MtButton>
          <MtButton v-if="output.format !== 'owners'" size="sm" :disabled="busy !== null" @click="ask(tr('谁负责', 'Who owns these'))">
            {{ tr('谁负责？', 'Who owns these?') }}
          </MtButton>
        </div>
      </div>
      <div v-else-if="output.kind === 'clarify'" class="assistant__output" role="status">
        {{ tr('请选择上方的可用操作，或重新描述问题。', 'Choose an available action above or rephrase your request.') }}
      </div>
      <div v-else-if="output.kind === 'suggestion'" class="assistant__output">
        <p>{{ output.intent === 'view_count' ? tr('要统计当前视图中可读的记录吗？', 'Count the records you can read in the current view?') : tr('要在当前工作区设计一张空表吗？', 'Design a blank table in this workspace?') }}</p>
        <MtButton size="sm" variant="primary" :disabled="busy !== null" data-testid="assistant-accept-interpretation" @click="acceptSuggestion">
          {{ tr('继续', 'Continue') }}
        </MtButton>
      </div>
      <div v-else-if="output.kind === 'count'" class="assistant__output" role="status" data-testid="assistant-count-result">
        <strong>{{ tr(`「${output.view}」共有 ${output.count} 条可读记录`, `${output.count} readable records in “${output.view}”`) }}</strong>
        <p>{{ tr(
          '统计使用服务器保存的共享或个人视图设置，以及当前搜索和临时筛选。折叠分组和日历范围属于本地显示。',
          'The read uses saved shared or personal view settings, the current search, and temporary filters. Collapsed groups and calendar ranges only affect the local display.',
        ) }}</p>
      </div>
      <div v-else-if="output.kind === 'ai'" class="assistant__output" data-testid="assistant-ai-fields">
        <strong>{{ tr('当前视图的 AI 字段', 'AI fields in the current view') }}</strong>
        <p v-if="!output.info.fields.length" role="status">
          {{ tr('当前视图没有可见且已配置的 AI 字段。', 'There are no visible, configured AI fields in this view.') }}
        </p>
        <template v-else>
          <label class="assistant__ai-select">
            {{ tr('选择要了解的字段', 'Choose a field to learn about') }}
            <select v-model="output.selectedId" data-testid="assistant-ai-field-choice">
              <option value="">{{ tr('选择字段', 'Select a field') }}</option>
              <option v-for="field in output.info.fields" :key="field.id" :value="field.id">{{ field.name }}</option>
            </select>
          </label>
          <template v-if="selectedAiField">
            <dl class="assistant__draft">
              <dt>{{ tr('AI 任务', 'AI task') }}</dt>
              <dd>{{ aiTaskLabel(selectedAiField.task) }}</dd>
              <dt>{{ tr('目标类型', 'Target type') }}</dt>
              <dd>{{ fieldTypeLabel(selectedAiField.targetType, isZh) }}</dd>
              <dt>{{ tr('配置权限', 'Configuration access') }}</dt>
              <dd>{{ selectedAiField.editable ? tr('你可以管理此字段的 AI 配置。', 'You can manage the AI configuration for this field.') : tr('字段管理员可以修改 AI 配置。', 'A field manager can change the AI configuration.') }}</dd>
            </dl>
            <p>{{ tr(
              '在表格视图中，打开该字段单元格的 AI 填充，预览生成内容。检查结果后在单元格中确认写入。写入需要该记录及字段的编辑权限。',
              'In the grid view, choose AI fill in a cell in this field to preview the generated value. Review the result and confirm it in the cell. Saving requires edit access to the record and field.',
            ) }}</p>
            <p v-if="!output.info.modelAvailable" role="status">
              {{ tr('当前模型不可用。模型恢复后可生成预览。', 'The model is currently unavailable. Preview is available when the model returns.') }}
            </p>
          </template>
        </template>
      </div>
      <MetaBusinessAssistantSummaryForm
        v-else-if="output.kind === 'summary'"
        class="assistant__output"
        :fields="output.info.fields"
        :model-available="output.info.modelAvailable"
        :is-zh="isZh"
        :busy="busy !== null"
        data-testid="assistant-summary-form"
        @confirm="createSummary"
      />
      <div v-else-if="output.kind === 'summaryCreated'" class="assistant__output" role="status" data-testid="assistant-summary-created">
        <strong>{{ tr(`已创建摘要列「${output.name}」`, `Created summary field “${output.name}”`) }}</strong>
        <p v-if="output.modelAvailable">{{ tr(
          '在该列的单元格中选择 AI 填充。检查预览后确认写入。',
          'Choose AI fill in a cell in this field. Review the preview and confirm to save the result.',
        ) }}</p>
        <p v-else>{{ tr('模型可用后，可以在该列的单元格内使用 AI 填充。', 'Use AI fill in a cell in this field when the model is available.') }}</p>
      </div>
      <MetaBusinessAssistantTableForm
        v-else-if="output.kind === 'editing'"
        class="assistant__output"
        :is-zh="isZh"
        :busy="busy !== null"
        :initial="output.input"
        :suggested="output.suggested"
        @submit="previewTable"
      />
      <div v-else-if="output.kind === 'preview'" class="assistant__output" data-testid="assistant-table-preview">
        <strong>{{ tr('请确认空表结构', 'Review the blank table structure') }}</strong>
        <dl class="assistant__draft">
          <dt>{{ tr('目标工作区', 'Target workspace') }}</dt>
          <dd>{{ output.draft.baseName }}</dd>
          <dt>{{ tr('表名', 'Table name') }}</dt>
          <dd>{{ output.draft.name }}</dd>
          <dt>{{ tr('字段', 'Fields') }}</dt>
          <dd>
            <ul>
              <li v-for="field in output.draft.fields" :key="field.name">
                {{ field.name }} · {{ fieldTypeLabel(field.type, isZh) }}
                <span v-if="field.options?.length">({{ field.options.join(isZh ? '、' : ', ') }})</span>
              </li>
            </ul>
          </dd>
          <dt>{{ tr('视图', 'Views') }}</dt>
          <dd>
            <ul>
              <li v-for="view in output.draft.views" :key="view.type">
                {{ view.name }} · {{ viewTypeLabel(view.type, isZh) }}<span v-if="view.groupField"> · {{ view.groupField }}</span>
              </li>
            </ul>
          </dd>
          <dt>{{ tr('初始记录数', 'Initial record count') }}</dt>
          <dd>{{ output.draft.recordCount }}</dd>
        </dl>
        <div class="assistant__actions">
          <MtButton size="sm" :disabled="busy !== null" @click="editPreview(output.draft)">{{ tr('修改结构', 'Edit structure') }}</MtButton>
          <MtButton size="sm" variant="primary" :loading="busy === 'commit'" :disabled="busy !== null" data-testid="assistant-commit-table" @click="commitTable">
            {{ tr('确认创建空表', 'Confirm and create blank table') }}
          </MtButton>
        </div>
      </div>
      <div v-else-if="output.kind === 'created'" class="assistant__output" role="status" data-testid="assistant-table-created">
        <strong>{{ tr(`已创建「${output.name}」`, `Created “${output.name}”`) }}</strong>
        <p>{{ tr('初始记录数为 0。', 'The table starts with zero records.') }}</p>
        <MtButton size="sm" variant="primary" :disabled="busy !== null" data-testid="assistant-open-table" @click="openCreatedTable">
          {{ tr('打开新表', 'Open new table') }}
        </MtButton>
      </div>
      <div v-if="capability?.canManage" class="assistant__policy">
        <div>
          <strong>{{ tr('本表的助手设置', 'Assistant settings for this table') }}</strong>
          <p>{{ capability.mode === 'disabled' ? tr('已禁用', 'Disabled') : tr('遵循部署设置', 'Uses deployment setting') }}</p>
        </div>
        <MtButton
          size="sm"
          :disabled="busy !== null"
          data-testid="assistant-toggle-policy"
          @click="setPolicy(capability.mode === 'disabled' ? 'inherit' : 'disabled')"
        >
          {{ capability.mode === 'disabled' ? tr('恢复遵循部署设置', 'Use deployment setting') : tr('在本表禁用', 'Disable for this table') }}
        </MtButton>
      </div>
    </div>
  </AssistantSidePanel>
</template>

<script setup lang="ts">
import { computed, onMounted, onScopeDispose, ref, useId, watch } from 'vue'
import AssistantLauncher, { assistantBrand } from '../../components/AssistantLauncher.vue'
import AssistantSidePanel from '../../components/AssistantSidePanel.vue'
import { onAuthSessionSwitch, readAuthSessionSignature } from '../../composables/authPrincipal'
import { commitAssistantTable, previewAssistantTable } from '../api/businessAssistantDrafts'
import type { AssistantTableDraft, AssistantTableInput, AssistantTableResult } from '../api/businessAssistantDrafts'
import type { BusinessAssistantCapabilities, MultitableApiClient } from '../api/client'
import { MtButton } from '../ui'
import { exactBusinessAssistantIntent, isProcurementTableRequest } from '../utils/business-assistant-intent'
import { followUpFilterLabels, resolveFollowUpQuestion, type FollowUpFormat, type FollowUpPanel } from '../utils/follow-up-conversation'
import type { FollowUpFilter } from '../utils/follow-up-reminders'
import { fieldTypeLabel } from '../utils/meta-core-labels'
import { viewTypeLabel } from '../utils/meta-manager-labels'
import MetaBusinessAssistantTableForm from './MetaBusinessAssistantTableForm.vue'
import MetaBusinessAssistantSummaryForm from './MetaBusinessAssistantSummaryForm.vue'

type SuggestedIntent = 'view_count' | 'blank_table'
type Intent = SuggestedIntent | 'ai_fields' | 'ai_summary'
type Action = 'opening' | 'interpret' | 'query' | 'explain' | 'summarySources' | 'createSummary' | 'structure' | 'preview' | 'commit' | 'policy' | 'navigate'
type TableStructure = Pick<AssistantTableInput, 'name' | 'fields' | 'kanbanField'>
type AiFieldsExplanation = Awaited<ReturnType<MultitableApiClient['explainAssistantAiFields']>>
type SummarySources = Awaited<ReturnType<MultitableApiClient['assistantSummarySources']>>
type SummaryPlan = Omit<Parameters<MultitableApiClient['createAssistantSummaryField']>[0], 'sheetId' | 'viewId'>
type Output =
  | { kind: 'none' | 'clarify' }
  | { kind: 'suggestion'; intent: SuggestedIntent; question: string }
  | { kind: 'count'; count: number; view: string }
  | { kind: 'followUp'; filter: FollowUpFilter; format: FollowUpFormat }
  | { kind: 'ai'; info: AiFieldsExplanation; selectedId: string }
  | { kind: 'summary'; info: SummarySources }
  | { kind: 'summaryCreated'; name: string; modelAvailable: boolean }
  | { kind: 'editing'; input?: TableStructure; suggested?: boolean }
  | { kind: 'preview'; draft: AssistantTableDraft }
  | { kind: 'created'; result: AssistantTableResult; name: string }

const props = defineProps<{
  isZh: boolean
  client: Pick<MultitableApiClient,
    'businessAssistantCapabilities' | 'interpretBusinessAssistant' | 'countAssistantView' | 'setBusinessAssistantPolicy'
    | 'explainAssistantAiFields' | 'suggestAssistantTableStructure' | 'assistantSummarySources' | 'createAssistantSummaryField'
  >
  baseId: string
  baseName: string
  sheetId: string
  sheetName: string
  viewId: string
  viewName: string
  canReadSheet: boolean
  canReadView: boolean
  followUpView?: boolean
  followUpPanel?: FollowUpPanel | null
  canCreateSheet: boolean
  canManageFields: boolean
  unsavedFilters: boolean
  search?: string
  viewerFilter?: string
  openTable: (result: AssistantTableResult) => Promise<void>
  refreshSummaryFields: (sheetId: string, viewId: string) => Promise<boolean>
}>()

const panelId = useId()
const questionId = useId()
const assistantTrigger = ref<InstanceType<typeof AssistantLauncher> | null>(null)
const capability = ref<BusinessAssistantCapabilities | null>(null)
const open = ref(false)
const question = ref('')
const error = ref('')
const busy = ref<Action | null>(null)
const output = ref<Output>({ kind: 'none' })
const followUpShortcuts: FollowUpFilter[] = ['open', 'overdue', 'today', 'undated']
const filterName = (filter: FollowUpFilter) => followUpFilterLabels[filter][props.isZh ? 0 : 1]
const followUpAnswer = computed(() => {
  const current = output.value
  const panel = props.followUpPanel
  return props.followUpView && current.kind === 'followUp' && current.filter === panel?.selected ? panel.summary : null
})
const countPrompt = computed(() => tr('当前视图有多少条记录？', 'How many records are in the current view?'))
const aiFieldsPrompt = computed(() => tr('这个 AI 字段怎么用？', 'How do I use this AI field?'))
const selectedAiField = computed(() => {
  const state = output.value
  return state.kind === 'ai' ? state.info.fields.find((field) => field.id === state.selectedId) : undefined
})
const summaryPrompt = computed(() => tr('配置 AI 摘要列', 'Configure an AI summary field'))
const canConfigureSummary = computed(() => props.canReadView && props.canManageFields)
const writing = computed(() => busy.value === 'commit' || busy.value === 'createSummary')
const tablePrompt = computed(() => tr('新建空表', 'Create a blank table'))
const procurementTablePrompt = computed(() => tr('创建采购跟进表', 'Create a procurement follow-up table'))
const scopeLabel = computed(() => [props.baseName, props.sheetName, props.viewName].filter(Boolean).join(' / '))
const canDraftTable = computed(() => Boolean(props.baseId && props.canCreateSheet))
const busyLabel = computed(() => ({
  opening: tr('正在检查助手权限…', 'Checking assistant access…'),
  interpret: tr('正在理解请求…', 'Interpreting your request…'),
  query: tr('正在读取当前视图…', 'Reading the current view…'),
  explain: tr('正在读取 AI 字段说明…', 'Reading AI field guidance…'),
  summarySources: tr('正在读取可用于摘要的字段…', 'Loading fields available for summarization…'),
  createSummary: tr('正在创建摘要列…', 'Creating the summary field…'),
  structure: tr('正在生成结构建议…', 'Preparing a structure suggestion…'),
  preview: tr('正在生成结构预览…', 'Preparing the structure preview…'),
  commit: tr('正在创建空表…', 'Creating the blank table…'),
  policy: tr('正在保存助手设置…', 'Saving assistant settings…'),
  navigate: tr('正在打开新表…', 'Opening the new table…'),
}[busy.value ?? 'opening']))

let actionRevision = 0
let checkRevision = 0
let alive = true
let signature = readAuthSessionSignature()
function tr(zh: string, en: string) { return props.isZh ? zh : en }

function aiTaskLabel(task: AiFieldsExplanation['fields'][number]['task']) {
  const labels: Record<string, string> = {
    summarize: tr('总结内容', 'Summarize content'),
    classify: tr('分类', 'Classify content'),
    extract: tr('提取信息', 'Extract information'),
    translate: tr('翻译', 'Translate content'),
  }
  return labels[task] ?? tr('字段任务', 'Configured task')
}

function clearOutput() {
  output.value = { kind: 'none' }
  question.value = ''
}

function close() {
  actionRevision += 1
  checkRevision += 1
  busy.value = null
  open.value = false
  error.value = ''
  clearOutput()
}

function syncSession() {
  const current = readAuthSessionSignature()
  if (current === signature) return
  signature = current
  resetScope()
}

function resetScope() {
  close()
  capability.value = null
  void refreshCapability()
}

function scopeKey() {
  return JSON.stringify([props.baseId, props.sheetId, props.viewId, props.canReadSheet, props.canReadView, props.canManageFields, props.followUpView])
}

function captureScope() {
  const expected = scopeKey()
  const session = signature
  return () => alive && session === signature && session === readAuthSessionSignature()
    && expected === scopeKey()
}

function applyCapability(next: BusinessAssistantCapabilities | null) {
  capability.value = next
  if (!next?.enabled) clearOutput()
}

async function refreshCapability(isCurrent = captureScope()) {
  const check = ++checkRevision
  if (!props.sheetId || !props.canReadSheet || typeof props.client.businessAssistantCapabilities !== 'function') return false
  try {
    const next = await props.client.businessAssistantCapabilities(props.sheetId)
    if (isCurrent() && check === checkRevision) applyCapability(next)
    return isCurrent() && check === checkRevision
  } catch {
    if (isCurrent() && check === checkRevision) {
      applyCapability(null)
      if (open.value) error.value = tr('无法验证助手权限。', 'Assistant access could not be verified.')
    }
    return false
  }
}

function runAction(action: Action, run: (isCurrent: () => boolean) => Promise<void>, recheck = true) {
  syncSession()
  if (!open.value || busy.value) return
  const revision = ++actionRevision
  const sameScope = captureScope()
  const isCurrent = () => revision === actionRevision && sameScope()
  busy.value = action
  error.value = ''
  void (async () => {
    try {
      if (recheck && (!await refreshCapability(isCurrent) || !capability.value?.enabled)) return
      if (isCurrent()) await run(isCurrent)
    } catch (cause) {
      if (isCurrent()) actionFailed(cause, action)
    } finally {
      if (isCurrent()) busy.value = null
    }
  })()
}

function actionFailed(cause: unknown, action: Action) {
  const failure = cause as { status?: number; code?: string } | null
  if (action === 'query' && failure?.status === 413) {
    error.value = tr('当前视图超出可统计范围。请缩小筛选或搜索范围后重试。', 'This view exceeds the count limit. Narrow the view filters or search and try again.')
    return
  }
  if (failure?.status === 401 || failure?.status === 403 || failure?.status === 404) {
    clearOutput()
    if (failure?.status === 401 || failure?.code === 'BUSINESS_ASSISTANT_DISABLED') {
      applyCapability(null)
    }
    error.value = tr('当前会话无法完成此操作。请检查助手和访问权限。', 'This session cannot complete the action. Check assistant and access permissions.')
    return
  }
  if (output.value.kind === 'preview' && (failure?.status === 410 || failure?.code === 'DRAFT_TARGET_CHANGED' || failure?.code === 'DRAFT_VERSION_CHANGED')) {
    editPreview(output.value.draft)
    error.value = tr('草案已失效，请重新预览。', 'This draft expired or changed. Preview it again.')
    return
  }
  if (action === 'preview' && failure?.status === 400) {
    error.value = tr('请检查字段名称和选项。名称须唯一，单选字段需要 1–30 个不同的选项，每项最多 100 字。', 'Check the field names and options. Use unique names and 1–30 distinct options per single-select field, up to 100 characters each.')
    return
  }
  error.value = tr('操作未完成，请重试。', 'The action could not be completed. Try again.')
}

function toggle() {
  syncSession()
  if (writing.value) return
  if (open.value) {
    close()
    return
  }
  open.value = true
  checkAccess()
}

function checkAccess() {
  runAction('opening', async (isCurrent) => { await refreshCapability(isCurrent) }, false)
}

function ask(text: string) {
  question.value = text
  submitQuestion()
}

function submitQuestion() {
  const text = question.value.trim()
  if (!text || busy.value) return
  output.value = { kind: 'none' }
  const intent = exactBusinessAssistantIntent(text)
  if (props.followUpView && (!intent || intent === 'view_count')) {
    queryFollowUp(intent === 'view_count' ? '统计当前事项' : text)
    return
  }
  if (intent) {
    executeIntent(intent, isProcurementTableRequest(text) ? text : undefined)
    return
  }
  runAction('interpret', async (isCurrent) => {
    const answer = await props.client.interpretBusinessAssistant(props.sheetId, text)
    if (!isCurrent()) return
    if (answer.available && ((answer.intent === 'view_count' && props.canReadView) || (answer.intent === 'blank_table' && canDraftTable.value))) {
      output.value = { kind: 'suggestion', intent: answer.intent, question: text }
    } else {
      output.value = { kind: 'clarify' }
    }
  })
}

function queryFollowUp(text: string) {
  const panel = props.followUpPanel
  const selected = panel?.selected
  runAction('query', async isCurrent => {
    if (!panel || !selected || panel !== props.followUpPanel || selected !== panel.selected) {
      error.value = tr('跟进范围已变化，请重新提问。', 'The follow-up scope changed. Ask again.')
      return
    }
    const request = resolveFollowUpQuestion(text, selected)
    if (request.kind !== 'query') {
      error.value = request.kind === 'disjoint'
        ? tr('这两个日期范围没有交集。可以先查看全部，再选择新的范围。', 'These date groups do not overlap. Show all before choosing a new group.')
        : tr('可以问“哪些已逾期”，再追问“还有几条”或“谁负责”。外购和采购回复请在项目看板查询。', 'Ask which items are overdue, then ask how many or who owns them. Check purchasing and replies on the project board.')
      return
    }
    const result = await panel.queryFollowUps(request.filter, isCurrent)
    if (!isCurrent() || panel !== props.followUpPanel) return
    if (result !== 'ready') {
      error.value = {
        editing: tr('请先保存或取消当前编辑，再查询跟进事项。', 'Save or cancel your edits before asking about follow-ups.'),
        busy: tr('跟进表正在更新，请稍后重试。', 'The table is updating. Try again shortly.'),
        unavailable: tr('无法重新核对跟进事项，请刷新后重试。', 'Could not verify the current items. Refresh and try again.'),
        missing: tr('当前视图缺少可读取的状态或跟进截止日，无法按此条件判断。', 'This filter requires readable status or due date fields.'),
        empty: tr('当前没有可访问的跟进事项。', 'There are no follow-up items you can access here.'),
      }[result]
      return
    }
    if (request.format === 'owners' && panel.summary?.count && !panel.summary.rows.some(item => item.owner !== undefined)) {
      error.value = tr('当前范围没有可读取的负责人信息。', 'Owner information is not available in this selection.')
      return
    }
    output.value = { kind: 'followUp', filter: request.filter, format: request.format }
  })
}

function acceptSuggestion() {
  if (output.value.kind !== 'suggestion') return
  const { intent, question: originalQuestion } = output.value
  executeIntent(intent, intent === 'blank_table' ? originalQuestion : undefined)
}

function executeIntent(intent: Intent, structureQuestion?: string) {
  output.value = { kind: 'none' }
  if (intent === 'blank_table') {
    runAction('structure', async (isCurrent) => {
      if (!canDraftTable.value) {
        output.value = { kind: 'clarify' }
        return
      }
      const suggested = structureQuestion
        ? (await props.client.suggestAssistantTableStructure(props.sheetId, structureQuestion)).structure
        : null
      if (isCurrent() && canDraftTable.value) {
        output.value = { kind: 'editing', input: suggested ?? undefined, suggested: Boolean(suggested) }
      }
    })
    return
  }
  if (intent === 'ai_summary') {
    runAction('summarySources', async (isCurrent) => {
      if (!canConfigureSummary.value) {
        error.value = tr('需要当前视图的字段管理权限。', 'Field management access is required for this view.')
        return
      }
      const info = await props.client.assistantSummarySources(props.sheetId, props.viewId)
      if (isCurrent()) output.value = { kind: 'summary', info }
    })
    return
  }
  if (intent === 'ai_fields') {
    runAction('explain', async (isCurrent) => {
      if (!ensureReadableView()) return
      const info = await props.client.explainAssistantAiFields(props.sheetId, props.viewId)
      if (isCurrent()) {
        output.value = { kind: 'ai', info, selectedId: info.fields.length === 1 ? info.fields[0].id : '' }
      }
    })
    return
  }
  runAction('query', async (isCurrent) => {
    if (!ensureReadableView()) return
    if (props.unsavedFilters) {
      error.value = tr('请先应用当前视图的筛选或排序更改，再统计记录。', 'Apply the current view’s filter or sort changes before counting records.')
      return
    }
    const { count } = await props.client.countAssistantView({
      sheetId: props.sheetId,
      viewId: props.viewId,
      search: props.search || undefined,
      viewerFilter: props.viewerFilter,
    })
    if (!isCurrent()) return
    if (!Number.isSafeInteger(count) || count < 0) {
      error.value = tr('无法按当前视图条件统计，请检查筛选。', 'The count is unavailable with these view settings. Check the filters.')
      return
    }
    output.value = { kind: 'count', count, view: props.viewName }
  })
}

function createSummary(plan: SummaryPlan) {
  if (output.value.kind !== 'summary' || !canConfigureSummary.value) return
  const { info } = output.value
  const sheetId = props.sheetId
  const viewId = props.viewId
  runAction('createSummary', async (isCurrent) => {
    const result = await props.client.createAssistantSummaryField({ sheetId, viewId, ...plan })
    if (!isCurrent()) return
    output.value = { kind: 'summaryCreated', name: result.name, modelAvailable: info.modelAvailable }
    if (!await props.refreshSummaryFields(sheetId, viewId) && isCurrent()) {
      error.value = tr('摘要列已创建。请刷新当前视图以显示新列。', 'The summary field is saved. Refresh the current view to display it.')
    }
  })
}

function ensureReadableView() {
  if (props.canReadView && props.viewId) return true
  error.value = props.followUpView
    ? tr('请在跟进事项区查看本视图中的事项。', 'Use the Follow-up items panel to view the items here.')
    : tr('请选择有权读取的数据视图。', 'Choose a data view you can read.')
  return false
}

function editPreview(draft: AssistantTableDraft) {
  output.value = { kind: 'editing', input: { name: draft.name, fields: draft.fields, kanbanField: draft.kanbanField } }
}

function previewTable(input: TableStructure) {
  runAction('preview', async (isCurrent) => {
    if (!canDraftTable.value) return
    const draft = await previewAssistantTable({ kind: 'emptyTable', baseId: props.baseId, ...input }, isCurrent)
    if (isCurrent() && draft.baseId === props.baseId && draft.version === 1 && draft.recordCount === 0 && draft.draftId) {
      output.value = { kind: 'preview', draft }
    }
  })
}

function commitTable() {
  if (output.value.kind !== 'preview') return
  const { draft } = output.value
  runAction('commit', async (isCurrent) => {
    if (!canDraftTable.value || draft.baseId !== props.baseId) return
    const result = await commitAssistantTable(draft, isCurrent)
    if (isCurrent() && result.baseId === props.baseId && result.recordCount === 0 && result.sheetId && result.viewId) {
      output.value = { kind: 'created', result, name: draft.name }
    }
  })
}

function openCreatedTable() {
  if (output.value.kind !== 'created') return
  const { result } = output.value
  runAction('navigate', () => props.openTable(result))
}

function setPolicy(mode: BusinessAssistantCapabilities['mode']) {
  runAction('policy', async (isCurrent) => {
    if (!await refreshCapability(isCurrent) || !capability.value?.canManage || !isCurrent()) return
    const updated = await props.client.setBusinessAssistantPolicy(props.sheetId, mode)
    if (isCurrent()) applyCapability(updated)
  }, false)
}

function checkOnFocus() {
  syncSession()
  if (!busy.value) void refreshCapability()
}

watch(scopeKey, resetScope)
watch(() => props.followUpPanel?.selected, () => {
  if (output.value.kind === 'followUp') output.value = { kind: 'none' }
}, { flush: 'sync' })
watch(question, (current) => {
  if (output.value.kind === 'suggestion' && current.trim() !== output.value.question) output.value = { kind: 'none' }
})
watch(() => [props.search, props.viewerFilter, props.unsavedFilters], () => {
  if (busy.value === 'query') {
    actionRevision += 1
    busy.value = null
  }
  if (output.value.kind === 'count') output.value = { kind: 'none' }
}, { flush: 'sync' })
watch(() => props.canCreateSheet, (canCreate) => {
  if (!canCreate && ['editing', 'preview', 'created'].includes(output.value.kind)) {
    clearOutput()
    if (busy.value === 'preview' || busy.value === 'commit' || busy.value === 'navigate') {
      actionRevision += 1
      busy.value = null
    }
  }
}, { flush: 'sync' })
const unsubscribe = onAuthSessionSwitch(syncSession)
onMounted(() => {
  window.addEventListener('storage', syncSession)
  window.addEventListener('focus', checkOnFocus)
  void refreshCapability()
})
onScopeDispose(() => {
  alive = false
  unsubscribe()
  window.removeEventListener('storage', syncSession)
  window.removeEventListener('focus', checkOnFocus)
})
</script>

<style scoped>
.assistant { display: grid; gap: var(--ms-space-3); min-width: 0; }
.assistant p { margin: 0; line-height: 1.5; }
.assistant__items { margin: 0; padding-inline-start: var(--ms-space-4); line-height: 1.65; }
.assistant__items span { color: var(--ms-text-2); }
.assistant__policy {
  display: flex;
  justify-content: space-between;
  align-items: start;
  gap: var(--ms-space-2);
}
.assistant__policy p, .assistant__notice { color: var(--ms-text-2); }
.assistant__policy { padding-top: var(--ms-space-3); border-top: 1px solid var(--ms-border-light); }
.assistant__question { display: grid; gap: var(--ms-space-2); }
.assistant__question-row, .assistant__actions { display: flex; flex-wrap: wrap; gap: var(--ms-space-2); }
.assistant__ai-select { display: grid; gap: var(--ms-space-1); }
.assistant__question-row input, .assistant__ai-select select {
  flex: 1 1 240px;
  min-width: 0;
  padding: var(--ms-space-2);
  color: var(--ms-text-1);
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  font: inherit;
}
.assistant__output {
  display: grid;
  justify-items: start;
  gap: var(--ms-space-2);
  min-width: 0;
  overflow-wrap: anywhere;
  padding: var(--ms-space-3);
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-sm);
  background: var(--ms-bg-page);
}
.assistant__retry { justify-self: start; }
.assistant__error { color: var(--ms-color-danger); }
.assistant__draft { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--ms-space-2); margin: 0; }
.assistant__draft dd { margin: 0; }
.assistant__draft ul { margin: 0; padding-left: var(--ms-space-4); }
</style>
