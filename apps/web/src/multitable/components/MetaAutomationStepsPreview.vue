<template>
  <!-- iPaaS S4-d: shown only while both switches are on for the session and a rule here reads a connection. -->
  <section v-if="previewable.length > 0" class="meta-steps-preview" data-steps-preview="true" :aria-label="t('title')">
    <strong>{{ t('title') }}</strong>
    <p class="meta-steps-preview__note" data-steps-preview-note="true">{{ t('note') }}</p>

    <div class="meta-steps-preview__controls">
      <label class="meta-steps-preview__field">
        <span>{{ t('rule') }}</span>
        <select v-model="ruleId" data-steps-preview-rule="true" :disabled="running">
          <option v-for="rule in previewable" :key="rule.id" :value="rule.id">{{ rule.name || t('unnamed') }}</option>
        </select>
      </label>
      <template v-if="rowFieldId">
        <label class="meta-steps-preview__field">
          <span>{{ t('search') }}</span>
          <input v-model="search" type="search" data-steps-preview-search="true" :disabled="running" @keydown.enter.prevent="loadRecords()" @change="searchChanged">
        </label>
        <label class="meta-steps-preview__field">
          <span>{{ t('record') }}</span>
          <select v-model="recordId" data-steps-preview-record="true" :disabled="running || records.length === 0">
            <option value="" disabled>{{ records.length === 0 && recordsLoaded ? t('noRecords') : t('pickRecord') }}</option>
            <option v-for="record in records" :key="record.id" :value="record.id">{{ record.display || t('emptyRecord') }}</option>
          </select>
        </label>
        <MtButton v-if="moreRecords" data-steps-preview-more="true" :disabled="running || loadingMore" @click="loadRecords(true)">{{ t('moreRecords') }}</MtButton>
      </template>
      <MtButton data-steps-preview-run="true" :disabled="running || !ruleId || (rowFieldId !== null && !recordId)" @click="run">{{ t('run') }}</MtButton>
      <MtButton v-if="running" data-steps-preview-cancel="true" @click="cancel">{{ t('cancel') }}</MtButton>
      <MtButton v-if="result && !running" data-steps-preview-clear="true" @click="clear">{{ t('clear') }}</MtButton>
    </div>
    <p v-if="recordsFailed" class="meta-steps-preview__error" role="alert" data-steps-preview-records-error="true">{{ t('recordsFailed') }}</p>

    <p v-if="running" role="status" data-steps-preview-status="running">{{ t('running') }}</p>
    <p v-else-if="errorCode" class="meta-steps-preview__error" role="alert" data-steps-preview-status="error">{{ errorText }}</p>

    <p v-if="written" role="status" data-steps-preview-written="true">{{ t('written') }}</p>
    <p v-if="writeError" class="meta-steps-preview__error" role="alert" data-steps-preview-write-error="true">{{ writeError }}</p>

    <div v-if="result" data-steps-preview-result="true">
      <ol class="meta-steps-preview__steps">
        <li v-for="step in result.steps" :key="step.stepPath ?? step.index" data-steps-preview-step="true">{{ callConnectionStepText(step.output, isZh) }}</li>
      </ol>
      <p v-for="branch in result.branches" :key="branch.index" data-steps-preview-branch="true">{{ branchText(branch) }}</p>
      <p v-if="stoppedText" class="meta-steps-preview__error" role="alert" data-steps-preview-stopped="true">{{ stoppedText }}</p>
      <p v-if="result.failed" data-steps-preview-failed="true">{{ failedText(result.failed) }}</p>
      <template v-if="result.rows && result.columns">
        <p v-if="result.rows.length === 0" data-steps-preview-empty="true">{{ t('empty') }}</p>
        <div v-else class="meta-steps-preview__scroll">
          <table class="meta-steps-preview__table" data-steps-preview-rows="true">
            <thead><tr><th>#</th><th v-for="column in result.columns" :key="column">{{ column }}</th></tr></thead>
            <tbody>
              <tr v-for="(row, index) in result.rows" :key="index">
                <td>{{ index + 1 }}</td>
                <td v-for="column in result.columns" :key="column">{{ display(row[column]) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="offer" class="meta-steps-preview__write" data-steps-preview-write="true">
          <template v-if="offer.ready">
            <strong>{{ t('writeTitle') }}</strong>
            <p data-steps-preview-row="true">{{ offer.row.map(({ fieldId, value }) => `${fieldName(fieldId)}：${display(value)}`).join('；') }}</p>
            <p v-if="sameName" class="meta-steps-preview__error" role="alert" data-steps-preview-same-name="true">{{ t('sameName') }}</p>
            <table class="meta-steps-preview__table" data-steps-preview-changes="true">
              <thead><tr><th>{{ t('field') }}</th><th>{{ t('before') }}</th><th>{{ t('after') }}</th></tr></thead>
              <tbody>
                <tr v-for="change in offer.changes" :key="change.fieldId">
                  <td>{{ fieldName(change.fieldId) }}</td><td>{{ display(change.current) }}</td><td>{{ display(change.value) }}</td>
                </tr>
              </tbody>
            </table>
            <MtButton data-steps-preview-confirm="true" :disabled="writing" @click="confirm">{{ t(writing ? 'writing' : 'confirm') }}</MtButton>
          </template>
          <p v-else data-steps-preview-write-refused="true">{{ refusedText(offer) }}</p>
        </div>
        <p v-if="!written" class="meta-steps-preview__note">{{ t('notSaved') }}</p>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { useFeatureFlags } from '../../stores/featureFlags'
import type { AutomationStepsPreviewResult, MultitableApiClient } from '../api/client'
import { branchActions, CALL_CONNECTION_ACTION_TYPE, TRANSFORM_RECORDS_ACTION_TYPE } from '../callConnectionAuthoring'
import { callConnectionErrorText, callConnectionStepText } from '../callConnectionStepView'
import type { AutomationRule } from '../types'
import { MtButton } from '../ui'

const props = defineProps<{ visible: boolean; sheetId: string; rules: AutomationRule[]; client?: MultitableApiClient; fields?: ReadonlyArray<{ id: string; name: string }> }>()

/** A confirmation was answered, whatever the answer: the sheet on screen may be out of date. */
const emit = defineEmits<{ (e: 'records-changed'): void }>()

const { isZh } = useLocale()
const flags = useFeatureFlags()
const LABELS = {
  title: ['预览读取结果', 'Preview what is read'],
  note: ['会真正读取一次外部系统。只运行规则里的读取和转换步骤，不执行其他动作；预览本身不写入表格。', 'Reads the external system once, for real. Only the read and convert steps of the rule run; the preview itself writes nothing to the sheet.'],
  rule: ['规则', 'Rule'],
  unnamed: ['未命名规则', 'Unnamed rule'],
  search: ['查找行', 'Find a row'],
  record: ['选一行', 'Row'],
  pickRecord: ['请选择', 'Choose'],
  noRecords: ['没有找到', 'Nothing found'],
  moreRecords: ['更多行', 'More rows'],
  emptyRecord: ['（空）', '(empty)'],
  recordsFailed: ['行列表没有加载出来，请重新查找。', 'The rows could not be loaded. Search again.'],
  run: ['开始预览', 'Preview'],
  cancel: ['取消', 'Cancel'],
  clear: ['清除结果', 'Clear'],
  running: ['正在读取…', 'Reading…'],
  empty: ['读取成功，但没有找到数据。', 'The read worked but found nothing.'],
  writeTitle: ['写回这一行', 'Write to this row'],
  field: ['字段', 'Field'],
  before: ['现在的值', 'Now'],
  after: ['写入后', 'After'],
  confirm: ['确认写入', 'Write'],
  writing: ['正在重新读取并写入…', 'Reading again and writing…'],
  written: ['已写入这一行。', 'The row was written.'],
  notOneRow: ['读到的结果不是正好一条，不能写回。', 'The result is not exactly one row, so it cannot be written.'],
  notWritable: ['你不能修改这一行，或其中要写入的字段，所以不能写回。', 'You may not edit this row, or a field this writes to.'],
  sameName: ['还有别的行显示同样的名称，写入前请核对是不是这一行。', 'Another row has the same name. Check that this is the right one before you write.'],
  notSaved: ['结果只显示在这里，关闭后就没有了。', 'The result is shown here only and is gone when you close this.'],
} as const
const t = (key: keyof typeof LABELS) => LABELS[key][isZh.value ? 0 : 1]
function branchLabel(index: number, key: string): string {
  const rule = previewable.value.find(({ id }) => id === ruleId.value)
  if (!rule) return key
  const action = actionsOf(rule)[index]
  if (action?.type !== 'condition_branch') return key
  const config = action.config as {
    branches?: Array<{ key?: unknown; label?: unknown }>
    defaultBranch?: { key?: unknown; label?: unknown } | null
  } | undefined
  const branches = [...(Array.isArray(config?.branches) ? config.branches : []), config?.defaultBranch]
  const label = branches.find((branch) => branch?.key === key)?.label
  return typeof label === 'string' && label.trim() ? label : key
}
const branchText = ({ index, key }: { index: number; key: string | null }) => {
  if (key === null) return isZh.value ? `第 ${index + 1} 步：没有分支符合条件。` : `Step ${index + 1}: no branch applies.`
  const label = branchLabel(index, key)
  if (result.value?.steps.some((step) => step.index === index && step.stepPath)) {
    return isZh.value ? `第 ${index + 1} 步走分支「${label}」。预览只执行读取和转换。` : `Step ${index + 1} took branch "${label}". Only reads and conversions ran.`
  }
  return isZh.value ? `第 ${index + 1} 步：会走分支「${label}」。预览不执行分支里的动作。` : `Step ${index + 1}: would take branch "${label}". A preview does not run its actions.`
}

const ERRORS: Record<string, readonly [string, string]> = {
  STEPS_PREVIEW_DENIED: ['只有规则的创建者、并且有权使用这个连接，才能预览。', 'Only the person who created the rule, with access to the connection, can preview it.'],
  STEPS_PREVIEW_NOT_FOUND: ['规则已不存在，请刷新。', 'The rule no longer exists. Refresh the page.'],
  STEPS_PREVIEW_INPUT: ['规则刚刚改过，请刷新后重新选择。', 'The rule has just changed. Refresh and choose again.'],
  STEPS_PREVIEW_NOT_PREVIEWABLE: ['这条规则没有可以预览的读取步骤。', 'This rule has no read step to preview.'],
  STEPS_PREVIEW_DISABLED: ['本部署没有开启这个功能。', 'This feature is turned off on this deployment.'],
  STEPS_PREVIEW_CANCELLED: ['已取消。', 'Cancelled.'],
  RATE_LIMITED: ['预览太频繁，请一分钟后再试。', 'Too many previews. Try again in a minute.'],
}

const WRITE_ERRORS: Record<string, readonly [string, string]> = {
  ROW_WRITEBACK_CHANGED: ['这一行、规则或读到的数据已经变了，没有写入。请重新预览。', 'The row, the rule or the data changed, so nothing was written. Preview again.'],
  ROW_WRITEBACK_NOT_ONE_ROW: ['重新读取后不是正好一条，没有写入。请重新预览。', 'Reading again did not find exactly one row, so nothing was written. Preview again.'],
  ROW_WRITEBACK_NOT_CONFIGURED: ['规则已经改过，没有写入。请刷新页面。', 'The rule changed, so nothing was written. Refresh the page.'],
  ROW_WRITEBACK_FORBIDDEN: ['你不能修改其中的字段，没有写入。', 'You may not edit one of these fields. Nothing was written.'],
  ROW_WRITEBACK_REFUSED: ['有字段不接受读到的值，或者这一行已锁定，没有写入。', 'A field does not take this value, or the row is locked. Nothing was written.'],
  ROW_WRITEBACK_DISABLED: ['本部署没有开启写回，没有写入。', 'Writing back is turned off on this deployment. Nothing was written.'],
  RATE_LIMITED: ['操作太频繁，没有写入。请一分钟后重新预览。', 'Too many requests, so nothing was written. Preview again in a minute.'],
}

type ActionLike = { type?: unknown; config?: unknown }
const actionsOf = (rule: AutomationRule): ActionLike[] => (rule.actions?.length ? rule.actions : [{ type: rule.actionType, config: rule.actionConfig }])
const firstRead = (rule: AutomationRule) => actionsOf(rule).find(({ type }) => type === CALL_CONNECTION_ACTION_TYPE)

const previewable = computed(() => (
  props.visible && flags.hasFeature('integrationAutomationCallConnection') && flags.hasFeature('automationStepOutputs')
    ? props.rules.filter((rule) => {
        const nested = actionsOf(rule).flatMap(({ type, config }) => type === 'condition_branch' ? branchActions(config) : [])
        if (nested.some(({ type }) => type === CALL_CONNECTION_ACTION_TYPE || type === TRANSFORM_RECORDS_ACTION_TYPE)
          && !flags.hasFeature('integrationAutomationBranchSteps')) return false
        return !!firstRead(rule) || nested.some(({ type }) => type === CALL_CONNECTION_ACTION_TYPE)
      })
    : []
))
const ruleId = ref('')
/** What the chosen rule does now: saving other steps under the same id makes an earlier answer another rule's. */
const chosenActions = computed(() => {
  const rule = previewable.value.find(({ id }) => id === ruleId.value)
  return rule ? JSON.stringify(actionsOf(rule)) : ''
})
/** The field the chosen rule takes from a picked row; its values label the rows. Null: the rule takes no row. */
const rowFieldId = computed(() => {
  const rule = previewable.value.find(({ id }) => id === ruleId.value)
  const config = rule && firstRead(rule)?.config as { rowInput?: { columns?: Record<string, string> } } | undefined
  return Object.values(config?.rowInput?.columns ?? {})[0] ?? null
})

const search = ref('')
const records = shallowRef<Array<{ id: string; display: string }>>([])
const recordsLoaded = ref(false)
const recordsFailed = ref(false)
const moreRecords = ref(false)
const loadingMore = ref(false)
const recordId = ref('')
let recordsTicket = 0
let recordsSearch: string | null = null

// Read values stay in these refs: never in a store, browser storage, a log or telemetry.
const result = shallowRef<AutomationStepsPreviewResult | null>(null)
const errorCode = ref('')
const running = ref(false)
const writing = ref(false)
const written = ref(false)
const writeError = ref('')
let writeTicket = 0
let controller: AbortController | null = null

const errorText = computed(() => ERRORS[errorCode.value]?.[isZh.value ? 0 : 1] ?? (isZh.value ? '现在无法预览，请稍后再试。' : 'The preview is not available right now. Try again later.'))
/** A stop that no step line above explains, such as a row that could not be used. */
const stoppedText = computed(() => {
  const current = result.value
  if (!current || current.reason === 'ok' || current.steps.some(({ output }) => output.reason === current.reason)) return null
  return callConnectionErrorText(`${current.outcome}(${current.reason})`, isZh.value)
})
function failedText({ rows, fields }: { rows: number[]; fields: string[] }): string {
  const shown = rows.slice(0, 10).join(isZh.value ? '、' : ', ')
  const more = rows.length > 10
  return isZh.value
    ? `没能转换的行：第 ${shown} 行${more ? `等 ${rows.length} 行` : ''}；列：${fields.join('、')}`
    : `Rows that could not be converted: ${shown}${more ? ` and ${rows.length - 10} more` : ''}; columns: ${fields.join(', ')}`
}
const offer = computed(() => (written.value || writeError.value ? null : result.value?.writeBack ?? null))
/** Rows are listed by one field only, so two of them can look alike. */
const sameName = computed(() => {
  const chosen = records.value.find(({ id }) => id === recordId.value)
  return chosen !== undefined && records.value.some(({ id, display: label }) => id !== chosen.id && label === chosen.display)
})
function refusedText({ reason, fieldIds = [] }: { reason: string; fieldIds?: string[] }): string {
  if (reason === 'not_one_row') return t('notOneRow')
  if (reason !== 'wrong_kind') return t('notWritable')
  const names = fieldIds.map(fieldName).join(isZh.value ? '、' : ', ')
  return isZh.value
    ? `这些字段收不下读到的值，不能写回：${names}。请先在规则里加转换步骤；下拉字段只收它已有的选项。`
    : `These fields do not take the value that was read: ${names}. Add a convert step to the rule; a select field takes only its own options.`
}
const fieldName = (id: string) => props.fields?.find((field) => field.id === id)?.name ?? id
const display = (value: unknown): string => (value === null || value === undefined ? '' : String(value))

function clear() {
  // The write goes on at the server; its answer no longer belongs to what is on screen.
  writeTicket += 1
  writing.value = false
  written.value = false
  writeError.value = ''
  result.value = null
  errorCode.value = ''
}
function cancel() {
  controller?.abort()
}
/** A late answer of the forgotten request is ignored. */
function forget() {
  controller?.abort()
  controller = null
  running.value = false
  clear()
}

/** Rows with the same label cannot be told apart by a search, so the list has to go on past its first page. */
async function loadRecords(more = false) {
  const query = search.value.trim()
  if (!more) recordsSearch = query
  const ticket = ++recordsTicket
  const shown = more ? records.value : []
  if (!more) {
    recordId.value = ''
    records.value = []
    recordsLoaded.value = false
    moreRecords.value = false
  }
  recordsFailed.value = false
  loadingMore.value = more
  if (!props.client || !rowFieldId.value) return
  try {
    const page = await props.client.listRecordSummaries({ sheetId: props.sheetId, displayFieldId: rowFieldId.value, search: query || undefined, limit: 50, ...(more ? { offset: shown.length } : {}) })
    if (ticket !== recordsTicket) return
    records.value = [...shown, ...page.records.map(({ id, display: label }) => ({ id, display: label }))]
    moreRecords.value = page.page.hasMore === true
    recordsLoaded.value = true
  } catch {
    if (ticket === recordsTicket) {
      recordsFailed.value = true
      if (!more) recordsSearch = null
    }
  } finally {
    if (ticket === recordsTicket) loadingMore.value = false
  }
}

/** Enter has already searched when leaving the box reports the same text as a change; Enter itself always asks again. */
function searchChanged() {
  if (search.value.trim() !== recordsSearch) void loadRecords()
}

async function run() {
  if (!props.client || running.value) return
  clear()
  const own = new AbortController()
  controller = own
  running.value = true
  try {
    const answer = await props.client.previewAutomationSteps(props.sheetId, ruleId.value, rowFieldId.value ? recordId.value : null, { signal: own.signal })
    if (controller === own) result.value = answer
  } catch (error) {
    if (controller !== own) return
    const code = (error as { code?: unknown })?.code
    errorCode.value = own.signal.aborted ? 'STEPS_PREVIEW_CANCELLED' : typeof code === 'string' ? code : 'STEPS_PREVIEW_UNAVAILABLE'
  } finally {
    if (controller === own) {
      controller = null
      running.value = false
    }
  }
}

async function confirm() {
  const current = offer.value
  if (!props.client || !current?.ready || writing.value) return
  const ticket = ++writeTicket
  writing.value = true
  try {
    await props.client.confirmAutomationRowWriteBack(props.sheetId, ruleId.value, { recordId: recordId.value, recordVersion: current.recordVersion, digest: current.digest })
    if (ticket === writeTicket) written.value = true
  } catch (error) {
    if (ticket !== writeTicket) return
    const code = String((error as { code?: unknown })?.code ?? '')
    // Refused by the preview itself: it never came to a write. Anything else may have been written.
    const known = WRITE_ERRORS[code] ?? (code.startsWith('STEPS_PREVIEW_') ? ['没有写入。请重新预览。', 'Nothing was written. Preview again.'] as const : null)
    writeError.value = (known ?? ['不确定有没有写入。请先看这一行，再决定是否重试。', 'It is not known whether the row was written. Look at the row before you try again.'])[isZh.value ? 0 : 1]
  } finally {
    if (ticket === writeTicket) writing.value = false
    // The sheet leaves out live updates that are this person's own.
    emit('records-changed')
  }
}

watch(previewable, (rules) => {
  if (!rules.some(({ id }) => id === ruleId.value)) ruleId.value = rules[0]?.id ?? ''
}, { immediate: true })
// Another rule, row, sheet or a closed drawer: what is on screen no longer belongs to the choice above it.
watch(() => [props.visible, props.sheetId, props.client, ruleId.value, recordId.value, chosenActions.value] as const, forget)
watch(() => [props.visible, props.sheetId, props.client, ruleId.value, rowFieldId.value] as const, () => {
  search.value = ''
  void loadRecords()
}, { immediate: true })
onBeforeUnmount(() => {
  recordsTicket += 1
  forget()
})
</script>

<style scoped>
.meta-steps-preview { margin-top: 16px; padding: 12px; border: 1px solid var(--ms-border); border-radius: 6px; }
.meta-steps-preview__note { margin: 6px 0; font-size: 12px; color: var(--ms-text-2); }
.meta-steps-preview__controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-end; }
.meta-steps-preview__field { display: flex; flex-direction: column; gap: 2px; font-size: 12px; }
.meta-steps-preview__field select, .meta-steps-preview__field input { max-width: 260px; }
.meta-steps-preview__error { color: var(--ms-color-danger); }
.meta-steps-preview__steps { margin: 8px 0; padding-left: 20px; font-size: 13px; }
.meta-steps-preview__write { margin-top: 12px; display: flex; flex-direction: column; gap: 6px; align-items: flex-start; }
.meta-steps-preview__scroll { overflow-x: auto; }
.meta-steps-preview__table { border-collapse: collapse; font-size: 12px; }
.meta-steps-preview__table th, .meta-steps-preview__table td { border: 1px solid var(--ms-border); padding: 2px 6px; text-align: left; }
</style>
