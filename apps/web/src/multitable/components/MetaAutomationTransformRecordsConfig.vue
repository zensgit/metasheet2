<script setup lang="ts">
import { computed } from 'vue'
import {
  blankFunction,
  blankMapping,
  fillTransformMappings,
  isTransformStepKey,
  type TransformFnDraft,
  type TransformLiteralDraft,
  type TransformMappingDraft,
  type TransformRecordsDraft,
} from '../transformRecordsAuthoring'
import { automationLabel, reshapeFunctionLabel } from '../utils/meta-automation-labels'

const props = defineProps<{
  config: Record<string, unknown>
  readOnly: boolean
  /** Names the other steps of the rule have now. */
  takenNames: readonly string[]
  isZh: boolean
  earlierSteps: ReadonlyArray<{ stepKey: string; columns: readonly string[] }>
  /** Picked-row columns, including checkbox fields. Shown only when this step opts in. */
  rowColumns: ReadonlyArray<{ name: string; type: string }>
  disabledBecause: '' | 'call' | 'steps' | 'branch'
}>()

const cfg = props.config as unknown as TransformRecordsDraft
if (!Array.isArray(cfg.trMappings) || cfg.trMappings.length === 0) cfg.trMappings = [blankMapping()]

const emit = defineEmits<{
  'rename-step': [payload: { from: string; to: string }]
}>()

const FN_ORDER = ['trim', 'upper', 'lower', 'toNumber', 'toDate', 'defaultValue', 'concat', 'dictMap'] as const

const chosenStep = computed(() => props.earlierSteps.find((step) => step.stepKey === cfg.trFromStep) ?? null)

const sourceColumns = computed(() => {
  const columns = [...(chosenStep.value?.columns ?? [])]
  if (cfg.trWithRow) {
    for (const row of props.rowColumns) {
      if (!columns.includes(row.name)) columns.push(row.name)
    }
  }
  return columns
})

const fromOptions = computed(() => {
  const options = props.earlierSteps.map((step) => step.stepKey)
  if (cfg.trFromStep && !options.includes(cfg.trFromStep)) options.unshift(cfg.trFromStep)
  return options
})

function sourceOptions(current: string): string[] {
  const options = [...sourceColumns.value]
  if (current && !options.includes(current)) options.unshift(current)
  return options
}

/** Runs when the author has finished the name (left the box or pressed Enter), never on what is typed on the way. */
function onStepKeyDone(): void {
  const value = cfg.trStepKey
  if (!isTransformStepKey(value) || props.takenNames.includes(value)) return
  const from = cfg.trStepKeyApplied
  cfg.trStepKeyApplied = value
  // The earlier name may have gone to another step meanwhile: a reference to it is that step's now.
  if (!isTransformStepKey(from) || from === value || props.takenNames.includes(from)) return
  emit('rename-step', { from, to: value })
}

/** The source's columns, and any still chosen that the source no longer has, so that it can be unticked. */
function joinableColumns(fn: TransformFnDraft): string[] {
  return [...new Set([...sourceColumns.value, ...fn.fields])]
}

function onFill(): void {
  cfg.trMappings = fillTransformMappings(cfg.trMappings, chosenStep.value?.columns ?? [])
}

function setFn(mapping: TransformMappingDraft, index: number, fn: string): void {
  const current = mapping.fns[index]
  if (!current || current.fn === fn) return
  mapping.fns.splice(index, 1, blankFunction(fn))
}

function moveFn(mapping: TransformMappingDraft, index: number, dir: number): void {
  const target = index + dir
  if (target < 0 || target >= mapping.fns.length) return
  const [row] = mapping.fns.splice(index, 1)
  mapping.fns.splice(target, 0, row)
}

function onDefaultKind(mapping: TransformMappingDraft, kind: string): void {
  if (kind === 'omit') {
    mapping.hasDefault = false
    return
  }
  mapping.hasDefault = true
  mapping.defaultValue.kind = kind as TransformLiteralDraft['kind']
}

function onFallbackKind(fn: TransformFnDraft, kind: string): void {
  if (kind === 'omit') {
    fn.hasFallback = false
    return
  }
  fn.hasFallback = true
  fn.fallback.kind = kind as TransformLiteralDraft['kind']
}

function toggleField(fn: TransformFnDraft, name: string, on: boolean): void {
  if (on) {
    if (!fn.fields.includes(name)) fn.fields.push(name)
    return
  }
  fn.fields = fn.fields.filter((field) => field !== name)
}

function literalKind(draft: TransformLiteralDraft): TransformLiteralDraft['kind'] {
  return draft.kind
}
</script>

<template>
  <div class="ms-tr" data-action-config="transform_records">
    <div v-if="readOnly" class="ms-tr__note" role="status" data-field="reshapeDisabled">
      {{ automationLabel(disabledBecause === 'branch' ? 'conditionBranch.stepsOff' : disabledBecause === 'steps' ? 'reshape.disabledStepOutputs' : 'reshape.disabledCall', isZh) }}
    </div>
    <div v-if="earlierSteps.length === 0" class="ms-tr__note" role="status" data-field="reshapeNeedsEarlier">
      {{ automationLabel('reshape.needsEarlier', isZh) }}
    </div>

    <label class="ms-tr__label">{{ automationLabel('reshape.fromLabel', isZh) }}</label>
    <el-select
      :model-value="cfg.trFromStep"
      class="ms-tr__control"
      :disabled="readOnly"
      :placeholder="automationLabel('reshape.fromPlaceholder', isZh)"
      data-field="reshapeFrom"
      @update:model-value="cfg.trFromStep = String($event ?? '')"
    >
      <el-option
        v-for="stepKey in fromOptions"
        :key="stepKey"
        :value="stepKey"
        :data-value="stepKey"
        :label="stepKey"
      />
    </el-select>

    <label class="ms-tr__label">{{ automationLabel('reshape.stepNameLabel', isZh) }}</label>
    <el-input
      :model-value="cfg.trStepKey"
      class="ms-tr__control"
      :disabled="readOnly"
      data-field="reshapeStepName"
      @update:model-value="cfg.trStepKey = String($event ?? '')"
      @change="onStepKeyDone"
    />
    <div v-if="!readOnly" class="ms-tr__hint" data-field="reshapeStepNameHint">
      {{ automationLabel('reshape.stepNameHint', isZh) }}
    </div>

    <el-checkbox
      class="ms-tr__check"
      data-field="reshapeWithRow"
      :disabled="readOnly"
      :model-value="cfg.trWithRow === true"
      @update:model-value="cfg.trWithRow = $event === true"
    >
      {{ automationLabel('reshape.withRow', isZh) }}
    </el-checkbox>

    <div class="ms-tr__toolbar">
      <button type="button" class="ms-tr__btn" data-field="reshapeFill" :disabled="readOnly" @click="onFill">
        {{ automationLabel('reshape.fill', isZh) }}
      </button>
      <button type="button" class="ms-tr__btn" data-field="reshapeRowAdd" :disabled="readOnly" @click="cfg.trMappings.push(blankMapping())">
        {{ automationLabel('reshape.rowAdd', isZh) }}
      </button>
    </div>

    <div
      v-for="(mapping, mIdx) in cfg.trMappings"
      :key="mIdx"
      class="ms-tr__row"
      :data-reshape-row="mIdx"
    >
      <label class="ms-tr__label">{{ automationLabel('reshape.sourceLabel', isZh) }}</label>
      <el-select
        :model-value="mapping.sourceField"
        class="ms-tr__control"
        :disabled="readOnly"
        :placeholder="automationLabel('reshape.sourceNone', isZh)"
        data-field="reshapeSource"
        @update:model-value="mapping.sourceField = String($event ?? '')"
      >
        <el-option value="" data-value="" :label="automationLabel('reshape.sourceNone', isZh)" />
        <el-option
          v-for="column in sourceOptions(mapping.sourceField)"
          :key="column"
          :value="column"
          :data-value="column"
          :label="column"
        />
      </el-select>

      <label class="ms-tr__label">{{ automationLabel('reshape.targetLabel', isZh) }}</label>
      <el-input
        :model-value="mapping.targetField"
        class="ms-tr__control"
        :disabled="readOnly"
        data-field="reshapeTarget"
        @update:model-value="mapping.targetField = String($event ?? '')"
      />

      <div v-for="(fn, fIdx) in mapping.fns" :key="fIdx" class="ms-tr__fn" :data-reshape-fn="fIdx">
        <el-select
          :model-value="fn.fn"
          class="ms-tr__control"
          :disabled="readOnly"
          data-field="reshapeFn"
          @update:model-value="setFn(mapping, fIdx, String($event ?? ''))"
        >
          <el-option
            v-for="name in FN_ORDER"
            :key="name"
            :value="name"
            :data-value="name"
            :label="reshapeFunctionLabel(name, isZh)"
          />
          <el-option
            v-if="!FN_ORDER.includes(fn.fn as typeof FN_ORDER[number])"
            :value="fn.fn"
            :data-value="fn.fn"
            :label="reshapeFunctionLabel(fn.fn, isZh)"
          />
        </el-select>

        <template v-if="fn.fn === 'toDate'">
          <label class="ms-tr__label">{{ automationLabel('reshape.dateFormat', isZh) }}</label>
          <el-select
            :model-value="fn.format || 'datetime'"
            class="ms-tr__control"
            :disabled="readOnly"
            data-field="reshapeDateFormat"
            @update:model-value="fn.format = String($event ?? '')"
          >
            <el-option value="date" data-value="date" :label="automationLabel('reshape.date', isZh)" />
            <el-option value="datetime" data-value="datetime" :label="automationLabel('reshape.dateTime', isZh)" />
          </el-select>
          <div class="ms-tr__hint">{{ automationLabel('reshape.dateHint', isZh) }}</div>
        </template>

        <template v-else-if="fn.fn === 'defaultValue'">
          <label class="ms-tr__label">{{ automationLabel('reshape.defaultLabel', isZh) }}</label>
          <div class="ms-tr__literal" data-field="reshapeFnValue">
            <el-select
              :model-value="literalKind(fn.value)"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralKind"
              @update:model-value="fn.value.kind = $event as TransformLiteralDraft['kind']"
            >
              <el-option value="text" data-value="text" :label="automationLabel('reshape.literalText', isZh)" />
              <el-option value="number" data-value="number" :label="automationLabel('reshape.literalNumber', isZh)" />
              <el-option value="yes" data-value="yes" :label="automationLabel('reshape.literalYes', isZh)" />
              <el-option value="no" data-value="no" :label="automationLabel('reshape.literalNo', isZh)" />
              <el-option value="empty" data-value="empty" :label="automationLabel('reshape.literalEmpty', isZh)" />
            </el-select>
            <el-input
              v-if="fn.value.kind === 'text'"
              :model-value="fn.value.text"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralText"
              @update:model-value="fn.value.text = String($event ?? '')"
            />
            <el-input
              v-else-if="fn.value.kind === 'number'"
              :model-value="fn.value.number"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralNumber"
              @update:model-value="fn.value.number = String($event ?? '')"
            />
          </div>
        </template>

        <template v-else-if="fn.fn === 'concat'">
          <div class="ms-tr__label">{{ automationLabel('reshape.concatFields', isZh) }}</div>
          <label v-for="column in joinableColumns(fn)" :key="column" class="ms-tr__check" :data-reshape-concat-field="column">
            <input
              type="checkbox"
              :disabled="readOnly"
              :checked="fn.fields.includes(column)"
              @change="toggleField(fn, column, ($event.target as HTMLInputElement).checked)"
            />
            {{ column }}
          </label>
          <label class="ms-tr__label">{{ automationLabel('reshape.concatSeparator', isZh) }}</label>
          <el-input
            :model-value="fn.separator"
            class="ms-tr__control"
            :disabled="readOnly"
            data-field="reshapeConcatSeparator"
            @update:model-value="fn.separator = String($event ?? '')"
          />
          <el-checkbox
            class="ms-tr__check"
            data-field="reshapeConcatCurrent"
            :disabled="readOnly"
            :model-value="fn.includeCurrent !== false"
            @update:model-value="fn.includeCurrent = $event === true"
          >
            {{ automationLabel('reshape.concatCurrent', isZh) }}
          </el-checkbox>
          <div class="ms-tr__label">{{ automationLabel('reshape.concatValues', isZh) }}</div>
          <div v-for="(value, vIdx) in fn.values" :key="vIdx" class="ms-tr__literal" :data-reshape-concat-value="vIdx">
            <el-select
              :model-value="value.kind"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralKind"
              @update:model-value="value.kind = $event as TransformLiteralDraft['kind']"
            >
              <el-option value="text" data-value="text" :label="automationLabel('reshape.literalText', isZh)" />
              <el-option value="number" data-value="number" :label="automationLabel('reshape.literalNumber', isZh)" />
              <el-option value="yes" data-value="yes" :label="automationLabel('reshape.literalYes', isZh)" />
              <el-option value="no" data-value="no" :label="automationLabel('reshape.literalNo', isZh)" />
              <el-option value="empty" data-value="empty" :label="automationLabel('reshape.literalEmpty', isZh)" />
            </el-select>
            <el-input
              v-if="value.kind === 'text'"
              :model-value="value.text"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralText"
              @update:model-value="value.text = String($event ?? '')"
            />
            <el-input
              v-else-if="value.kind === 'number'"
              :model-value="value.number"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralNumber"
              @update:model-value="value.number = String($event ?? '')"
            />
            <button type="button" class="ms-tr__btn" data-field="reshapeConcatValueRemove" :disabled="readOnly" @click="fn.values.splice(vIdx, 1)">
              {{ automationLabel('reshape.fnRemove', isZh) }}
            </button>
          </div>
          <button type="button" class="ms-tr__btn" data-field="reshapeConcatValueAdd" :disabled="readOnly" @click="fn.values.push({ kind: 'text', text: '', number: '' })">
            {{ automationLabel('reshape.concatValueAdd', isZh) }}
          </button>
        </template>

        <template v-else-if="fn.fn === 'dictMap'">
          <div v-for="(pair, pIdx) in fn.pairs" :key="pIdx" class="ms-tr__pair" :data-reshape-dict="pIdx">
            <label class="ms-tr__label">{{ automationLabel('reshape.dictFrom', isZh) }}</label>
            <el-input
              :model-value="pair.from"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeDictFrom"
              @update:model-value="pair.from = String($event ?? '')"
            />
            <label class="ms-tr__label">{{ automationLabel('reshape.dictTo', isZh) }}</label>
            <el-select
              :model-value="pair.to.kind"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralKind"
              @update:model-value="pair.to.kind = $event as TransformLiteralDraft['kind']"
            >
              <el-option value="text" data-value="text" :label="automationLabel('reshape.literalText', isZh)" />
              <el-option value="number" data-value="number" :label="automationLabel('reshape.literalNumber', isZh)" />
              <el-option value="yes" data-value="yes" :label="automationLabel('reshape.literalYes', isZh)" />
              <el-option value="no" data-value="no" :label="automationLabel('reshape.literalNo', isZh)" />
              <el-option value="empty" data-value="empty" :label="automationLabel('reshape.literalEmpty', isZh)" />
            </el-select>
            <el-input
              v-if="pair.to.kind === 'text'"
              :model-value="pair.to.text"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralText"
              @update:model-value="pair.to.text = String($event ?? '')"
            />
            <el-input
              v-else-if="pair.to.kind === 'number'"
              :model-value="pair.to.number"
              class="ms-tr__control"
              :disabled="readOnly"
              data-field="reshapeLiteralNumber"
              @update:model-value="pair.to.number = String($event ?? '')"
            />
            <button type="button" class="ms-tr__btn" data-field="reshapeDictRemove" :disabled="readOnly" @click="fn.pairs.splice(pIdx, 1)">
              {{ automationLabel('reshape.dictRemove', isZh) }}
            </button>
          </div>
          <button type="button" class="ms-tr__btn" data-field="reshapeDictAdd" :disabled="readOnly" @click="fn.pairs.push({ from: '', to: { kind: 'text', text: '', number: '' } })">
            {{ automationLabel('reshape.dictAdd', isZh) }}
          </button>
          <label class="ms-tr__label">{{ automationLabel('reshape.dictFallback', isZh) }}</label>
          <el-select
            :model-value="fn.hasFallback ? fn.fallback.kind : 'omit'"
            class="ms-tr__control"
            :disabled="readOnly"
            data-field="reshapeDictFallback"
            @update:model-value="onFallbackKind(fn, String($event ?? 'omit'))"
          >
            <el-option value="omit" data-value="omit" :label="automationLabel('reshape.dictFallbackOmit', isZh)" />
            <el-option value="empty" data-value="empty" :label="automationLabel('reshape.literalEmpty', isZh)" />
            <el-option value="text" data-value="text" :label="automationLabel('reshape.literalText', isZh)" />
            <el-option value="number" data-value="number" :label="automationLabel('reshape.literalNumber', isZh)" />
            <el-option value="yes" data-value="yes" :label="automationLabel('reshape.literalYes', isZh)" />
            <el-option value="no" data-value="no" :label="automationLabel('reshape.literalNo', isZh)" />
          </el-select>
          <el-input
            v-if="fn.hasFallback && fn.fallback.kind === 'text'"
            :model-value="fn.fallback.text"
            class="ms-tr__control"
            :disabled="readOnly"
            data-field="reshapeLiteralText"
            @update:model-value="fn.fallback.text = String($event ?? '')"
          />
          <el-input
            v-else-if="fn.hasFallback && fn.fallback.kind === 'number'"
            :model-value="fn.fallback.number"
            class="ms-tr__control"
            :disabled="readOnly"
            data-field="reshapeLiteralNumber"
            @update:model-value="fn.fallback.number = String($event ?? '')"
          />
        </template>

        <div class="ms-tr__fn-btns">
          <button type="button" class="ms-tr__btn" data-field="reshapeFnUp" :disabled="readOnly || fIdx === 0" @click="moveFn(mapping, fIdx, -1)">
            {{ automationLabel('reshape.fnUp', isZh) }}
          </button>
          <button type="button" class="ms-tr__btn" data-field="reshapeFnDown" :disabled="readOnly || fIdx === mapping.fns.length - 1" @click="moveFn(mapping, fIdx, 1)">
            {{ automationLabel('reshape.fnDown', isZh) }}
          </button>
          <button type="button" class="ms-tr__btn" data-field="reshapeFnRemove" :disabled="readOnly" @click="mapping.fns.splice(fIdx, 1)">
            {{ automationLabel('reshape.fnRemove', isZh) }}
          </button>
        </div>
      </div>

      <button type="button" class="ms-tr__btn" data-field="reshapeFnAdd" :disabled="readOnly" @click="mapping.fns.push(blankFunction('trim'))">
        {{ automationLabel('reshape.fnAdd', isZh) }}
      </button>

      <label class="ms-tr__label">{{ automationLabel('reshape.defaultLabel', isZh) }}</label>
      <el-select
        :model-value="mapping.hasDefault ? mapping.defaultValue.kind : 'omit'"
        class="ms-tr__control"
        :disabled="readOnly"
        data-field="reshapeDefaultKind"
        @update:model-value="onDefaultKind(mapping, String($event ?? 'omit'))"
      >
        <el-option value="omit" data-value="omit" :label="automationLabel('reshape.defaultOmit', isZh)" />
        <el-option value="empty" data-value="empty" :label="automationLabel('reshape.literalEmpty', isZh)" />
        <el-option value="text" data-value="text" :label="automationLabel('reshape.literalText', isZh)" />
        <el-option value="number" data-value="number" :label="automationLabel('reshape.literalNumber', isZh)" />
        <el-option value="yes" data-value="yes" :label="automationLabel('reshape.literalYes', isZh)" />
        <el-option value="no" data-value="no" :label="automationLabel('reshape.literalNo', isZh)" />
      </el-select>
      <el-input
        v-if="mapping.hasDefault && mapping.defaultValue.kind === 'text'"
        :model-value="mapping.defaultValue.text"
        class="ms-tr__control"
        :disabled="readOnly"
        data-field="reshapeDefaultText"
        @update:model-value="mapping.defaultValue.text = String($event ?? '')"
      />
      <el-input
        v-else-if="mapping.hasDefault && mapping.defaultValue.kind === 'number'"
        :model-value="mapping.defaultValue.number"
        class="ms-tr__control"
        :disabled="readOnly"
        data-field="reshapeDefaultNumber"
        @update:model-value="mapping.defaultValue.number = String($event ?? '')"
      />

      <button
        v-if="cfg.trMappings.length > 1"
        type="button"
        class="ms-tr__btn"
        data-field="reshapeRowRemove"
        :disabled="readOnly"
        @click="cfg.trMappings.splice(mIdx, 1)"
      >
        {{ automationLabel('reshape.rowRemove', isZh) }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.ms-tr {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ms-tr__label {
  color: var(--ms-text-2);
  font-size: 12px;
}
.ms-tr__control {
  width: 100%;
}
.ms-tr__hint,
.ms-tr__note {
  color: var(--ms-text-3);
  font-size: 12px;
  background: var(--ms-bg-page);
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  padding: 6px 8px;
}
.ms-tr__row,
.ms-tr__fn,
.ms-tr__pair,
.ms-tr__literal {
  display: flex;
  flex-direction: column;
  gap: 6px;
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  padding: 8px;
}
.ms-tr__toolbar,
.ms-tr__fn-btns {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.ms-tr__check {
  color: var(--ms-text-2);
  font-size: 12px;
  display: flex;
  gap: 6px;
  align-items: center;
}
.ms-tr__btn {
  color: var(--ms-color-primary);
  background: var(--ms-bg-page);
  border: 1px solid var(--ms-border);
  border-radius: 6px;
  padding: 2px 8px;
  cursor: pointer;
}
.ms-tr__btn:disabled {
  color: var(--ms-text-3);
  cursor: default;
}
</style>
