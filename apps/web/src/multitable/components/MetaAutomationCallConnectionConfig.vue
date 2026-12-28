<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElCheckbox } from 'element-plus'
import { ReadSourceApiError, listReadSourceConfigs } from '../../services/integration/readSourceConfigs'
import { getDefaultIntegrationScope, listAutomationConnections } from '../../services/integration/workbench'
import {
  describeCallConnectionReference,
  columnsOfListedRead,
  isCallConnectionStepKey,
  isStepReference,
  isUsableColumnName,
  listedReadNeedsKey,
  partitionCallConnectionReads,
  PICKED_ROW_FIELD_TYPES,
  ROW_INPUT_MAX_COLUMNS,
  rowReferenceColumn,
  writeBackRowsIncomplete,
  type CallConnectionDraft,
  type CallConnectionReadRow,
  type CallConnectionRowColumn,
} from '../callConnectionAuthoring'
import {
  automationLabel,
  callConnectionReferenceChoiceLabel,
  callConnectionInactiveText,
  callConnectionUnlistedText,
  callConnectionUnsharedText,
} from '../utils/meta-automation-labels'
import { isFieldReadOnlyForPeople } from '../utils/field-permissions'

const props = defineProps<{
  config: Record<string, unknown>
  readOnly: boolean
  branchDisabled?: boolean
  stepOutputsOn: boolean
  scheduledReadsOn: boolean
  /** Names the other steps of the rule have now. */
  takenNames: readonly string[]
  earlierSteps: ReadonlyArray<{ stepKey: string; columns: readonly string[] }>
  isZh: boolean
  fields: ReadonlyArray<{ id: string; name: string; type: string; property?: Record<string, unknown> }>
  /** Both switches on: the picked-row editor can be changed. */
  rowInputOn: boolean
  isFirstRead: boolean
  /** The deployment lets a confirmed preview be written to the picked row. */
  writeBackOn: boolean
  rowFillOn: boolean
  /** Columns of the rule's last read or convert step: what a preview shows. */
  resultColumns: readonly string[]
  /** Columns of the steps some later step reads together with the picked row. */
  mergedColumns: readonly string[]
  /** The columns the first read declares: any read of the rule may use one as its number. */
  sharedRowColumns: ReadonlyArray<{ name: string; type: string }>
}>()

const cfg = props.config as unknown as CallConnectionDraft
if (!Array.isArray(cfg.ccRowColumns)) cfg.ccRowColumns = []

const emit = defineEmits<{
  'rename-step': [payload: { from: string; to: string }]
  'rename-row-column': [payload: { from: string; to: string }]
}>()

const appliedRowNames: string[] = cfg.ccRowColumns.map((row) => (isUsableColumnName(row.name) ? row.name : ''))

type ListState = 'loading' | 'ready' | 'forbidden' | 'error'

const listState = ref<ListState>('loading')
const own = ref<CallConnectionReadRow[]>([])
const shared = ref<CallConnectionReadRow[]>([])
const unshared = ref(0)
const unmatched = ref(0)
const inactive = ref(0)
/** Kept to name the chosen read when it can no longer be offered. */
const approvedReads = ref<CallConnectionReadRow[]>([])
/** Only of connections the author can use. */
const connectionNames = ref(new Map<string, string | undefined>())
const listed = computed(() => [...own.value, ...shared.value])
const selectedShared = computed(() => shared.value.some((row) => row.id === cfg.ccConfigId))
let loadTicket = 0

const showStepName = computed(() => props.stepOutputsOn || cfg.ccStepKey !== '' || props.readOnly)
const showReferenceMode = computed(() => props.stepOutputsOn || cfg.ccKeyMode === 'reference' || cfg.ccKeyMode === 'row')
const showKey = computed(() => cfg.ccNeedsKey !== false)
const controlsDisabled = computed(() => props.readOnly)
const rowColumns = computed(() => (Array.isArray(cfg.ccRowColumns) ? cfg.ccRowColumns : []))
const showRowSection = computed(() => props.isFirstRead || rowColumns.value.length > 0 || cfg.ccRowInput !== undefined)
const rowControlsDisabled = computed(() => controlsDisabled.value || !props.rowInputOn || !props.isFirstRead)
const showRowPreview = computed(() => props.isFirstRead && rowColumns.value.length > 0)

const referenceChoices = computed(() => {
  const choices: Array<{ value: string; label: string }> = []
  for (const step of props.earlierSteps) {
    if (!isCallConnectionStepKey(step.stepKey)) continue
    for (const column of step.columns) {
      const value = `{{steps.${step.stepKey}.output.first.${column}}}`
      if (!isStepReference(value)) continue
      choices.push({ value, label: callConnectionReferenceChoiceLabel(step.stepKey, column, props.isZh) })
    }
    const countValue = `{{steps.${step.stepKey}.output.count}}`
    choices.push({ value: countValue, label: callConnectionReferenceChoiceLabel(step.stepKey, null, props.isZh) })
  }
  const current = cfg.ccKey
  if (current && isStepReference(current) && !choices.some((choice) => choice.value === current)) {
    const described = describeCallConnectionReference(current)
    choices.unshift({
      value: current,
      label: described
        ? callConnectionReferenceChoiceLabel(described.stepKey, described.column, props.isZh)
        : automationLabel('callConnection.selectedKept', props.isZh),
    })
  }
  return choices
})

const referenceModeDisabled = computed(() => controlsDisabled.value || (!props.stepOutputsOn && cfg.ccKeyMode !== 'reference') || referenceChoices.value.length === 0)
const keyModeDisabled = computed(() => controlsDisabled.value || (cfg.ccKeyMode === 'row' && !props.rowInputOn))

const rowKeyChoices = computed(() => {
  const choices: Array<{ value: string; label: string }> = []
  for (const column of props.sharedRowColumns) {
    if (column.type === 'boolean') continue
    choices.push({ value: `{{row.${column.name}}}`, label: column.name })
  }
  const current = cfg.ccKey
  const currentName = rowReferenceColumn(current)
  if (currentName && !choices.some((choice) => choice.value === current)) {
    choices.unshift({ value: current, label: currentName })
  }
  return choices
})

const showRowKeyMode = computed(() => rowKeyChoices.value.length > 0 || cfg.ccKeyMode === 'row')

function rowFieldOptions(currentId: string): Array<{ id: string; label: string }> {
  const options = props.fields
    .filter((field) => PICKED_ROW_FIELD_TYPES.has(field.type))
    .map((field) => ({ id: field.id, label: field.name }))
  if (currentId && !options.some((option) => option.id === currentId)) {
    options.unshift({ id: currentId, label: automationLabel('callConnection.rowFieldUnavailable', props.isZh) })
  }
  return options
}

const writeBack = computed(() => (Array.isArray(cfg.ccWriteBack) ? cfg.ccWriteBack : []))
const showWriteBack = computed(() => props.isFirstRead && (writeBack.value.length > 0 || (props.writeBackOn && rowColumns.value.length > 0)))
const writeBackDisabled = computed(() => rowControlsDisabled.value || !props.writeBackOn)
watch(() => writeBack.value.length, (length) => {
  if (length === 0) cfg.ccForEditors = false
})
const writeBackColumns = (current: string) => (!current || props.resultColumns.includes(current) ? props.resultColumns : [current, ...props.resultColumns])
/** A field can take one column only, so one that is already chosen on another line is left out. */
function writeBackFields(current: string): Array<{ id: string; label: string }> {
  const locked = automationLabel('callConnection.writeBackFieldLocked', props.isZh)
  const options = props.fields
    .filter((field) => PICKED_ROW_FIELD_TYPES.has(field.type))
    .filter((field) => field.id === current || !isFieldReadOnlyForPeople(field))
    .map((field) => ({
      id: field.id,
      label: isFieldReadOnlyForPeople(field)
        ? (props.isZh ? `${field.name}（${locked}）` : `${field.name} (${locked})`)
        : field.name,
    }))
  if (current && !options.some((option) => option.id === current)) {
    options.unshift({ id: current, label: automationLabel('callConnection.rowFieldUnavailable', props.isZh) })
  }
  return options.filter(({ id }) => id === current || !writeBack.value.some(({ fieldId }) => fieldId === id))
}
function addWriteBack(): void {
  cfg.ccWriteBack = [...writeBack.value, { fieldId: '', column: '' }]
}

function addRowColumn(): void {
  if (!Array.isArray(cfg.ccRowColumns)) cfg.ccRowColumns = []
  if (cfg.ccRowColumns.length >= ROW_INPUT_MAX_COLUMNS) return
  cfg.ccRowColumns.push({ name: '', fieldId: '' })
  appliedRowNames.push('')
}

function removeRowColumn(index: number): void {
  cfg.ccRowColumns?.splice(index, 1)
  appliedRowNames.splice(index, 1)
  // Without a picked row there is nothing to write back to: gone from the screen as it will be from the rule.
  if (rowColumns.value.length === 0) cfg.ccWriteBack = []
}

/** Runs when the author has finished the name (left the box or pressed Enter), never on what is typed on the way. */
function onRowNameDone(index: number): void {
  const row = cfg.ccRowColumns?.[index]
  if (!row) return
  const value = row.name
  const taken = (name: string) => rowColumns.value.some((other, at) => at !== index && other.name === name)
  // A name another line has, or a column read beside this row has, cannot be saved: a use of it would be ambiguous.
  if (!isUsableColumnName(value) || taken(value) || props.mergedColumns.includes(value)) return
  const from = appliedRowNames[index] ?? ''
  appliedRowNames[index] = value
  if (!isUsableColumnName(from) || from === value || taken(from)) return
  emit('rename-row-column', { from, to: value })
}

const selectedOptionLabel = computed(() => {
  const row = approvedReads.value.find((entry) => entry.id === cfg.ccConfigId)
  if (row) return optionLabel(row)
  if (cfg.ccObjectLabel) return cfg.ccObjectLabel
  if (cfg.ccConfigId) return automationLabel('callConnection.selectedKept', props.isZh)
  return ''
})

function optionLabel(row: CallConnectionReadRow): string {
  const mode = row.mode === 'list_page'
    ? automationLabel('callConnection.modeList', props.isZh)
    : automationLabel('callConnection.modeSingle', props.isZh)
  const name = row.object.trim() || automationLabel('callConnection.unnamedRead', props.isZh)
  return [connectionNames.value.get(row.systemId), name, mode, row.version && `v${row.version}`].filter(Boolean).join(' · ')
}

function isForbidden(error: unknown): boolean {
  return error instanceof ReadSourceApiError && error.status === 403
}

function applyListedRow(row: CallConnectionReadRow): void {
  cfg.ccObjectLabel = row.object.trim() || automationLabel('callConnection.unnamedRead', props.isZh)
  cfg.ccMode = row.mode
  cfg.ccWorkspaceId = row.workspaceId
  cfg.ccColumns = columnsOfListedRead(row)
  cfg.ccColumnsKnown = true
  cfg.ccNeedsKey = listedReadNeedsKey(row)
  if (cfg.ccNeedsKey) return
  cfg.ccKey = ''
  cfg.ccKeyMode = 'literal'
}

async function load(): Promise<void> {
  const ticket = ++loadTicket
  listState.value = 'loading'
  // The workspace the integration workbench is on, so that both show the same reads.
  const { workspaceId } = getDefaultIntegrationScope()
  const [readsResult, systemsResult] = await Promise.allSettled([
    listReadSourceConfigs({ workspaceId }, { status: 'approved', all: true }),
    listAutomationConnections({ workspaceId }),
  ])
  if (ticket !== loadTicket) return
  if (readsResult.status === 'rejected') {
    listState.value = isForbidden(readsResult.reason) ? 'forbidden' : 'error'
    return
  }
  if (systemsResult.status === 'rejected') {
    listState.value = 'error'
    return
  }
  const partitioned = partitionCallConnectionReads(readsResult.value, systemsResult.value)
  approvedReads.value = readsResult.value
  connectionNames.value = new Map(systemsResult.value.map(({ id, name }) => [id, name]))
  own.value = partitioned.own
  shared.value = partitioned.shared
  unshared.value = partitioned.unshared
  unmatched.value = partitioned.unmatched
  inactive.value = partitioned.inactive
  listState.value = 'ready'
  // Also one that can no longer be offered: it is still approved, so what it is called and needs is known.
  const selected = readsResult.value.find((row) => row.id === cfg.ccConfigId)
  if (selected) applyListedRow(selected)
}

function onReadChange(configId: string): void {
  cfg.ccConfigId = configId
  const row = listed.value.find((entry) => entry.id === configId)
  if (!row) return
  applyListedRow(row)
  // Only a list has pages, and no control here shows the number.
  if (row.mode !== 'list_page') delete cfg.ccPageIndex
}

function onKeyModeChange(mode: 'literal' | 'reference' | 'row'): void {
  cfg.ccKeyMode = mode
  if (mode === 'literal') {
    if (isStepReference(cfg.ccKey) || rowReferenceColumn(cfg.ccKey) !== null) cfg.ccKey = ''
    return
  }
  if (mode === 'reference') {
    if (!isStepReference(cfg.ccKey)) cfg.ccKey = referenceChoices.value[0]?.value ?? ''
    return
  }
  if (rowReferenceColumn(cfg.ccKey) === null) cfg.ccKey = rowKeyChoices.value[0]?.value ?? ''
}

/** Runs when the author has finished the name (left the box or pressed Enter), never on what is typed on the way. */
function onStepKeyDone(): void {
  const value = cfg.ccStepKey
  if (!isCallConnectionStepKey(value) || props.takenNames.includes(value)) return
  const from = cfg.ccStepKeyApplied
  cfg.ccStepKeyApplied = value
  // The earlier name may have gone to another step meanwhile: a reference to it is that step's now.
  if (!isCallConnectionStepKey(from) || from === value || props.takenNames.includes(from)) return
  emit('rename-step', { from, to: value })
}

const referenceSentence = computed(() => {
  const described = describeCallConnectionReference(cfg.ccKey)
  if (!described) return ''
  return callConnectionReferenceChoiceLabel(described.stepKey, described.column, props.isZh)
})

onMounted(() => {
  if (!props.branchDisabled) void load()
})
</script>

<template>
  <div class="ms-cc" data-action-config="call_connection">
    <div v-if="readOnly" class="ms-cc__note" role="status" data-field="callConnectionDisabled">
      {{ automationLabel(branchDisabled ? 'conditionBranch.stepsOff' : 'callConnection.disabled', isZh) }}
    </div>
    <div v-else class="ms-cc__hint" data-field="callConnectionSheetHint">
      {{ automationLabel('callConnection.sheetHint', isZh) }}
    </div>
    <div
      v-if="!stepOutputsOn && (cfg.ccStepKey !== '' || cfg.ccKeyMode === 'reference' || cfg.ccKeyMode === 'row' || rowColumns.length > 0)"
      class="ms-cc__note"
      role="status"
      data-field="callConnectionStepOutputsOff"
    >
      {{ automationLabel('callConnection.stepOutputsOff', isZh) }}
    </div>

    <label class="ms-cc__label">{{ automationLabel('callConnection.readLabel', isZh) }}</label>
    <el-select
      :model-value="cfg.ccConfigId"
      class="ms-cc__control"
      :disabled="controlsDisabled"
      :placeholder="automationLabel('callConnection.readPlaceholder', isZh)"
      data-field="callConnectionRead"
      @update:model-value="onReadChange"
    >
      <el-option
        v-if="cfg.ccConfigId && !listed.some((row) => row.id === cfg.ccConfigId)"
        :value="cfg.ccConfigId"
        :data-value="cfg.ccConfigId"
        :label="selectedOptionLabel"
      />
      <el-option-group
        v-if="listed.length > 0"
        :label="automationLabel('callConnection.groupOwn', isZh)"
        data-access-group="own"
      >
        <el-option
          v-for="row in own"
          :key="row.id"
          :value="row.id"
          :data-value="row.id"
          :label="optionLabel(row)"
        />
      </el-option-group>
      <el-option-group
        v-if="listed.length > 0"
        :label="automationLabel('callConnection.groupShared', isZh)"
        data-access-group="shared"
      >
        <el-option
          v-for="row in shared"
          :key="row.id"
          :value="row.id"
          :data-value="row.id"
          :label="optionLabel(row)"
        />
      </el-option-group>
    </el-select>
    <div v-if="selectedShared" class="ms-cc__note" role="status" data-field="callConnectionSharedReadNote">
      {{ automationLabel('callConnection.sharedReadNote', isZh) }}
    </div>
    <div v-if="listState === 'forbidden'" class="ms-cc__note" role="status" data-field="callConnectionListForbidden">
      {{ automationLabel('callConnection.forbidden', isZh) }}
    </div>
    <div v-else-if="listState === 'error'" class="ms-cc__alert" role="alert" data-field="callConnectionListError">
      <span>{{ automationLabel('callConnection.listError', isZh) }}</span>
      <button type="button" class="ms-cc__retry" data-field="callConnectionRetry" @click="load">
        {{ automationLabel('callConnection.retry', isZh) }}
      </button>
    </div>
    <div v-else-if="listState === 'ready' && listed.length === 0 && unmatched === 0 && unshared === 0 && inactive === 0" class="ms-cc__note" role="status" data-field="callConnectionListEmpty">
      {{ automationLabel('callConnection.listEmpty', isZh) }}
    </div>
    <div v-if="listState === 'ready' && unshared > 0" class="ms-cc__note" role="status" data-field="callConnectionUnshared">
      {{ callConnectionUnsharedText(unshared, isZh) }}
    </div>
    <div v-if="listState === 'ready' && inactive > 0" class="ms-cc__note" role="status" data-field="callConnectionInactive">
      {{ callConnectionInactiveText(inactive, isZh) }}
    </div>
    <div v-if="listState === 'ready' && unmatched > 0" class="ms-cc__note" role="status" data-field="callConnectionUnlisted">
      {{ callConnectionUnlistedText(unmatched, isZh) }}
    </div>

    <template v-if="showKey">
      <label class="ms-cc__label">{{ automationLabel('callConnection.keyLabel', isZh) }}</label>
      <el-select
        v-if="showReferenceMode"
        :model-value="cfg.ccKeyMode"
        class="ms-cc__control"
        :disabled="keyModeDisabled"
        data-field="callConnectionKeyMode"
        @update:model-value="onKeyModeChange"
      >
        <el-option value="literal" data-value="literal" :label="automationLabel('callConnection.keyModeLiteral', isZh)" />
        <el-option
          value="reference"
          data-value="reference"
          :disabled="referenceModeDisabled && cfg.ccKeyMode !== 'reference'"
          :label="automationLabel('callConnection.keyModeReference', isZh)"
        />
        <el-option
          v-if="showRowKeyMode"
          value="row"
          data-value="row"
          :label="automationLabel('callConnection.keyModeRow', isZh)"
        />
      </el-select>
      <el-input
        v-if="cfg.ccKeyMode === 'literal'"
        :model-value="cfg.ccKey"
        class="ms-cc__control"
        :disabled="controlsDisabled"
        data-field="callConnectionKey"
        @update:model-value="cfg.ccKey = String($event ?? '')"
      />
      <el-select
        v-else-if="cfg.ccKeyMode === 'row'"
        :model-value="cfg.ccKey"
        class="ms-cc__control"
        :disabled="controlsDisabled || !rowInputOn"
        :placeholder="automationLabel('callConnection.choose', isZh)"
        data-field="callConnectionKeyRow"
        @update:model-value="cfg.ccKey = String($event ?? '')"
      >
        <el-option
          v-for="choice in rowKeyChoices"
          :key="choice.value"
          :value="choice.value"
          :data-value="choice.value"
          :label="choice.label"
        />
      </el-select>
      <el-select
        v-else-if="stepOutputsOn || readOnly"
        :model-value="cfg.ccKey"
        class="ms-cc__control"
        :disabled="controlsDisabled || !stepOutputsOn"
        :placeholder="automationLabel('callConnection.choose', isZh)"
        data-field="callConnectionKeyRef"
        @update:model-value="cfg.ccKey = String($event ?? '')"
      >
        <el-option
          v-for="choice in referenceChoices"
          :key="choice.value"
          :value="choice.value"
          :data-value="choice.value"
          :label="choice.label"
        />
      </el-select>
      <div v-else class="ms-cc__note" role="status" data-field="callConnectionKeyRefText">{{ referenceSentence }}</div>
    </template>

    <template v-if="showStepName">
      <label class="ms-cc__label">{{ automationLabel('callConnection.stepNameLabel', isZh) }}</label>
      <el-input
        :model-value="cfg.ccStepKey"
        class="ms-cc__control"
        :disabled="controlsDisabled || !stepOutputsOn"
        data-field="callConnectionStepKey"
        @update:model-value="cfg.ccStepKey = String($event ?? '')"
        @change="onStepKeyDone"
      />
      <div v-if="stepOutputsOn && !readOnly" class="ms-cc__hint" data-field="callConnectionStepNameHint">
        {{ automationLabel('callConnection.stepNameHint', isZh) }}
      </div>
      <button
        v-else-if="!controlsDisabled && cfg.ccStepKey !== ''"
        type="button"
        class="ms-cc__retry"
        data-field="callConnectionStepNameRemove"
        @click="cfg.ccStepKey = ''"
      >
        {{ automationLabel('callConnection.stepNameRemove', isZh) }}
      </button>
    </template>

    <div v-if="isFirstRead && !readOnly && !scheduledReadsOn && !showRowPreview" class="ms-cc__note" role="status" data-field="callConnectionScheduleOff">
      {{ automationLabel(stepOutputsOn ? 'callConnection.scheduleOff' : 'callConnection.scheduleAndPreviewOff', isZh) }}
    </div>

    <section v-if="showRowSection" class="ms-cc__rows" data-field="callConnectionRowInput">
      <div class="ms-cc__label">{{ automationLabel('callConnection.rowSection', isZh) }}</div>
      <div v-if="showRowPreview && !cfg.ccForEditors" class="ms-cc__note" role="status" data-field="callConnectionRowPreviewOnly">
        {{ automationLabel('callConnection.rowPreviewOnly', isZh) }}
      </div>
      <div v-if="!rowInputOn" class="ms-cc__note" role="status" data-field="callConnectionRowOff">
        {{ automationLabel('callConnection.rowInputOff', isZh) }}
      </div>
      <div v-for="(column, index) in rowColumns" :key="index" class="ms-cc__row" :data-row-column="index">
        <label class="ms-cc__label">{{ automationLabel('callConnection.rowName', isZh) }}</label>
        <el-input
          :model-value="column.name"
          class="ms-cc__control"
          :disabled="rowControlsDisabled"
          data-field="callConnectionRowName"
          @update:model-value="column.name = String($event ?? '')"
          @change="onRowNameDone(index)"
        />
        <label class="ms-cc__label">{{ automationLabel('callConnection.rowField', isZh) }}</label>
        <el-select
          :model-value="column.fieldId"
          class="ms-cc__control"
          :disabled="rowControlsDisabled"
          :placeholder="automationLabel('callConnection.choose', isZh)"
          data-field="callConnectionRowField"
          @update:model-value="(column as CallConnectionRowColumn).fieldId = String($event ?? '')"
        >
          <el-option
            v-for="field in rowFieldOptions(column.fieldId)"
            :key="field.id"
            :value="field.id"
            :data-value="field.id"
            :label="field.label"
          />
        </el-select>
        <button type="button" class="ms-cc__retry" data-field="callConnectionRowRemove" :disabled="controlsDisabled || !rowInputOn" @click="removeRowColumn(index)">
          {{ automationLabel('callConnection.rowRemove', isZh) }}
        </button>
      </div>
      <button
        type="button"
        class="ms-cc__retry"
        data-field="callConnectionRowAdd"
        :disabled="rowControlsDisabled || rowColumns.length >= ROW_INPUT_MAX_COLUMNS"
        @click="addRowColumn"
      >
        {{ automationLabel('callConnection.rowAdd', isZh) }}
      </button>
    </section>

    <section v-if="showWriteBack" class="ms-cc__rows" data-field="callConnectionWriteBack">
      <div class="ms-cc__label">{{ automationLabel('callConnection.writeBackSection', isZh) }}</div>
      <div class="ms-cc__note" role="status" data-field="callConnectionWriteBackNote">
        {{ automationLabel(writeBackOn ? 'callConnection.writeBackNote' : 'callConnection.writeBackOff', isZh) }}
      </div>
      <div v-for="(entry, index) in writeBack" :key="index" class="ms-cc__row" :data-write-back="index">
        <label class="ms-cc__label">{{ automationLabel('callConnection.writeBackColumn', isZh) }}</label>
        <el-select v-model="entry.column" class="ms-cc__control" :disabled="writeBackDisabled" :placeholder="automationLabel('callConnection.choose', isZh)" data-field="callConnectionWriteBackColumn">
          <el-option v-for="column in writeBackColumns(entry.column)" :key="column" :value="column" :data-value="column" :label="column" />
        </el-select>
        <label class="ms-cc__label">{{ automationLabel('callConnection.writeBackField', isZh) }}</label>
        <el-select v-model="entry.fieldId" class="ms-cc__control" :disabled="writeBackDisabled" :placeholder="automationLabel('callConnection.choose', isZh)" data-field="callConnectionWriteBackField">
          <el-option v-for="field in writeBackFields(entry.fieldId)" :key="field.id" :value="field.id" :data-value="field.id" :label="field.label" />
        </el-select>
        <button type="button" class="ms-cc__retry" data-field="callConnectionWriteBackRemove" :disabled="controlsDisabled" @click="cfg.ccWriteBack?.splice(index, 1)">
          {{ automationLabel('callConnection.rowRemove', isZh) }}
        </button>
      </div>
      <button
        v-if="writeBackOn"
        type="button"
        class="ms-cc__retry"
        data-field="callConnectionWriteBackAdd"
        :disabled="writeBackDisabled || writeBack.length >= ROW_INPUT_MAX_COLUMNS || resultColumns.length === 0"
        @click="addWriteBack"
      >
        {{ automationLabel('callConnection.writeBackAdd', isZh) }}
      </button>
      <template v-if="rowFillOn || cfg.ccForEditors">
        <el-checkbox
          data-field="callConnectionForEditors"
          :disabled="controlsDisabled || writeBack.length === 0 || (!cfg.ccForEditors && (writeBackDisabled || writeBackRowsIncomplete(writeBack)))"
          :model-value="cfg.ccForEditors === true"
          @update:model-value="cfg.ccForEditors = $event === true"
        >
          {{ automationLabel('callConnection.forEditors', isZh) }}
        </el-checkbox>
        <div class="ms-cc__note">{{ automationLabel('callConnection.forEditorsNote', isZh) }}</div>
      </template>
    </section>
  </div>
</template>

<style scoped>
.ms-cc {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ms-cc__label {
  color: var(--ms-text-2);
  font-size: 12px;
}
.ms-cc__control {
  width: 100%;
}
.ms-cc__hint,
.ms-cc__note {
  color: var(--ms-text-3);
  font-size: 12px;
  background: var(--ms-bg-page);
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  padding: 6px 8px;
}
.ms-cc__alert {
  color: var(--ms-text-1);
  font-size: 12px;
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  padding: 6px 8px;
  display: flex;
  gap: 8px;
  align-items: center;
}
.ms-cc__retry {
  color: var(--ms-color-primary);
  background: var(--ms-bg-page);
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  padding: 2px 8px;
  cursor: pointer;
}
.ms-cc__retry:disabled {
  color: var(--ms-text-3);
  cursor: default;
}
.ms-cc__rows,
.ms-cc__row {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ms-cc__row {
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  padding: 8px;
}
</style>
