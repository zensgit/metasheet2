<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ReadSourceApiError, listReadSourceConfigs } from '../../services/integration/readSourceConfigs'
import { getDefaultIntegrationScope, listWorkbenchExternalSystems } from '../../services/integration/workbench'
import {
  describeCallConnectionReference,
  columnsOfListedRead,
  isCallConnectionStepKey,
  isStepReference,
  listedReadNeedsKey,
  partitionCallConnectionReads,
  type CallConnectionDraft,
  type CallConnectionReadRow,
} from '../callConnectionAuthoring'
import {
  automationLabel,
  callConnectionReferenceChoiceLabel,
  callConnectionUnlistedText,
} from '../utils/meta-automation-labels'

const props = defineProps<{
  config: Record<string, unknown>
  readOnly: boolean
  stepOutputsOn: boolean
  /** Names the other steps of the rule have now. */
  takenNames: readonly string[]
  earlierSteps: ReadonlyArray<{ stepKey: string; columns: readonly string[] }>
  isZh: boolean
}>()

const cfg = props.config as unknown as CallConnectionDraft

const emit = defineEmits<{
  'rename-step': [payload: { from: string; to: string }]
}>()

type ListState = 'loading' | 'ready' | 'forbidden' | 'error'

const listState = ref<ListState>('loading')
const listed = ref<CallConnectionReadRow[]>([])
const unmatched = ref(0)
let loadTicket = 0

const showStepName = computed(() => props.stepOutputsOn || cfg.ccStepKey !== '' || props.readOnly)
const showReferenceMode = computed(() => props.stepOutputsOn || cfg.ccKeyMode === 'reference')
const showKey = computed(() => cfg.ccNeedsKey !== false)
const controlsDisabled = computed(() => props.readOnly)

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

const selectedOptionLabel = computed(() => {
  const row = listed.value.find((entry) => entry.id === cfg.ccConfigId)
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
  return `${name} · ${mode}`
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
    listReadSourceConfigs({ workspaceId }, { status: 'approved' }),
    listWorkbenchExternalSystems({ workspaceId }),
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
  listed.value = partitioned.listed
  unmatched.value = partitioned.unmatched
  listState.value = 'ready'
  const selected = partitioned.listed.find((row) => row.id === cfg.ccConfigId)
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

function onKeyModeChange(mode: 'literal' | 'reference'): void {
  cfg.ccKeyMode = mode
  if (mode === 'literal') {
    if (isStepReference(cfg.ccKey)) cfg.ccKey = ''
    return
  }
  if (!isStepReference(cfg.ccKey)) {
    cfg.ccKey = referenceChoices.value[0]?.value ?? ''
  }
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
  void load()
})
</script>

<template>
  <div class="ms-cc" data-action-config="call_connection">
    <div v-if="readOnly" class="ms-cc__note" role="status" data-field="callConnectionDisabled">
      {{ automationLabel('callConnection.disabled', isZh) }}
    </div>
    <div
      v-if="!stepOutputsOn && (cfg.ccStepKey !== '' || cfg.ccKeyMode === 'reference')"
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
      <el-option
        v-for="row in listed"
        :key="row.id"
        :value="row.id"
        :data-value="row.id"
        :label="optionLabel(row)"
      />
    </el-select>
    <div v-if="listState === 'forbidden'" class="ms-cc__note" role="status" data-field="callConnectionListForbidden">
      {{ automationLabel('callConnection.forbidden', isZh) }}
    </div>
    <div v-else-if="listState === 'error'" class="ms-cc__alert" role="alert" data-field="callConnectionListError">
      <span>{{ automationLabel('callConnection.listError', isZh) }}</span>
      <button type="button" class="ms-cc__retry" data-field="callConnectionRetry" @click="load">
        {{ automationLabel('callConnection.retry', isZh) }}
      </button>
    </div>
    <div v-else-if="listState === 'ready' && unmatched > 0" class="ms-cc__note" role="status" data-field="callConnectionUnlisted">
      {{ callConnectionUnlistedText(unmatched, isZh) }}
    </div>
    <div v-else-if="listState === 'ready' && listed.length === 0" class="ms-cc__note" role="status" data-field="callConnectionListEmpty">
      {{ automationLabel('callConnection.listEmpty', isZh) }}
    </div>

    <template v-if="showKey">
      <label class="ms-cc__label">{{ automationLabel('callConnection.keyLabel', isZh) }}</label>
      <el-select
        v-if="showReferenceMode"
        :model-value="cfg.ccKeyMode"
        class="ms-cc__control"
        :disabled="controlsDisabled"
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
      </el-select>
      <el-input
        v-if="cfg.ccKeyMode !== 'reference'"
        :model-value="cfg.ccKey"
        class="ms-cc__control"
        :disabled="controlsDisabled"
        data-field="callConnectionKey"
        @update:model-value="cfg.ccKey = String($event ?? '')"
      />
      <el-select
        v-else-if="stepOutputsOn || readOnly"
        :model-value="cfg.ccKey"
        class="ms-cc__control"
        :disabled="controlsDisabled || !stepOutputsOn"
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
    </template>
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
</style>
