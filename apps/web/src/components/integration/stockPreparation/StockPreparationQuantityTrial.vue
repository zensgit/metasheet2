<template>
  <section class="quantity-trial" :aria-label="bi('按批试算', 'Batch quantity trial')">
    <header>
      <strong>{{ bi('原始变更', 'Source change') }} {{ before }} → {{ after }}</strong>
      <span v-if="oldSpec && newSpec">{{ bi('原始型号', 'Source model') }} {{ oldSpec }} → {{ newSpec }}</span>
      <small>{{ bi('关闭后清空试算', 'Closing clears this trial') }}</small>
    </header>
    <label class="choice">
      <input v-model="independent" type="checkbox" :aria-label="bi('本次为独立追加', 'Add as an independent batch')">
      {{ bi('本次为独立追加', 'Add as an independent batch') }}
    </label>
    <div class="incoming fields">
      <label>
        {{ independent ? bi('假设独立新增数', 'Trial addition') : bi('假设本次总需求', 'Trial total demand') }}
        <input
          type="number" :min="independent ? 1 : 0" step="1" :aria-label="bi('本次数量', 'Incoming quantity')"
          :value="displayNumber(incoming)" @input="incoming = numberFrom($event)">
      </label>
      <label>
        {{ bi('本次型号', 'Incoming model') }}
        <input v-model="incomingSpec" type="text" autocomplete="off" :aria-label="bi('本次型号', 'Incoming model')">
      </label>
    </div>
    <fieldset v-for="line in lines" :key="line.id" class="record">
      <legend>{{ recordName(line.id) }}</legend>
      <div class="record-head">
        <label v-if="!independent" class="choice">
          <input v-model="line.included" type="checkbox" :aria-label="fieldName(line.id, '纳入对照', 'include in comparison')">
          {{ bi('同一需求，纳入对照', 'Same demand, include in comparison') }}
        </label>
        <small v-if="line.state === 'completed'">{{ bi('试算保留完成行的型号和数量', 'The trial preserves the completed quantity and model') }}</small>
        <small v-if="independent || !line.included">{{ bi('原行保留，计入全部记录合计', 'Original row retained in the total across all records') }}</small>
        <button v-if="lines.length > 1" type="button" :aria-label="fieldName(line.id, '移除', 'remove')" @click="removeLine(line.id)">
          {{ bi('移除试算记录', 'Remove trial record') }}
        </button>
      </div>
      <div class="fields">
        <label>
          {{ bi('数量', 'Quantity') }}
          <input
            type="number" min="1" step="1" :aria-label="fieldName(line.id, '数量', 'quantity')"
            :value="displayNumber(line.quantity)" @input="line.quantity = numberFrom($event)">
        </label>
        <label>
          {{ bi('型号', 'Model') }}
          <input v-model="line.spec" type="text" autocomplete="off" :aria-label="fieldName(line.id, '型号', 'model')">
        </label>
        <label>
          {{ bi('状态', 'Status') }}
          <select v-model="line.state" :aria-label="fieldName(line.id, '状态', 'status')">
            <option v-for="state in states" :key="state" :value="state">{{ stateName(state) }}</option>
          </select>
        </label>
      </div>
    </fieldset>
    <button type="button" class="add" @click="addLine">{{ bi('补一条对照记录', 'Add a comparison record') }}</button>

    <fieldset v-if="needsReductions" class="record">
      <legend>
        {{ bi('分配减量', 'Allocate the reduction') }}
        <span v-if="result.delta !== null && result.delta < 0"> · {{ bi('共需减少', 'Total to reduce') }} {{ -result.delta }}</span>
      </legend>
      <p>{{ bi('填写每条未完成记录要减少的数量，留空表示该行不减。已完成行保留原数量和型号。', 'Enter the reduction for each open record. Leave it blank to keep the quantity. Completed records retain their quantity and model.') }}</p>
      <div class="fields">
        <label v-for="line in selected.filter(item => item.state === 'open')" :key="line.id">
          {{ fieldName(line.id, '减量', 'reduction') }}
          <input
            type="number" min="0" :max="line.quantity" step="1" :aria-label="fieldName(line.id, '减量', 'reduction')"
            :value="displayNumber(reductions[line.id])" @input="setReduction(line.id, $event)">
        </label>
      </div>
    </fieldset>

    <label v-if="modelChoice" class="treatment">
      {{ modelLabel }}
      <select v-model="treatment" :aria-label="modelLabel">
        <option value="unset">{{ bi('请选择', 'Choose an option') }}</option>
        <option v-if="modelChoice === 'increase'" value="increment">{{ bi('仅增量使用本次型号', 'Use the incoming model only for the increase') }}</option>
        <option v-else value="keep">{{ bi('保留原型号，仅核对数量', 'Keep existing models and check quantities only') }}</option>
        <option value="all">{{ modelChoice === 'increase'
          ? bi('纳入对照的全部数量换型', 'Switch all included quantities to the incoming model')
          : bi('剩余对照数量全部换成本次型号', 'Switch all retained comparison units to the incoming model') }}</option>
      </select>
    </label>
    <label class="choice verify">
      <input v-model="verified" type="checkbox" :aria-label="bi('已核实试算条件', 'Verify trial assumptions')" :aria-describedby="verificationId">
      <span :id="verificationId">
        {{ independent
          ? bi('已核实所有记录与本次数量的单位一致，本次数量是独立新增数。', 'I verified that all records and the incoming quantity use the same unit, and the incoming quantity is an independent addition.')
          : bi('已核实所有记录与本次数量的单位一致，勾选记录属于同一需求，本次数量是该需求的总数。', 'I verified that all records and the incoming quantity use the same unit, the selected records belong to one demand, and the incoming quantity is its total.') }}
        <template v-if="preservesCompletedModel">{{ bi('已完成行保留原型号和数量。', 'Completed records keep their original models and quantities.') }}</template>
      </span>
    </label>
    <div role="status" aria-live="polite">
      <p v-if="result.problem === 'spec' && modelChoice">{{ bi('请选择型号处理方式。', 'Choose how to handle the model change.') }}</p>
      <p v-else-if="result.problem">{{ localized(problems[result.problem]) }}</p>
      <div v-else data-testid="quantity-trial-result" class="result">
        <strong>{{ bi('试算明细', 'Trial breakdown') }}</strong>
        <span v-if="independent">{{ bi('独立追加', 'Independent addition') }} {{ incoming }}</span>
        <span v-else>{{ bi('对照合计', 'Comparison basis') }} {{ result.basis }} · {{ bi('差额', 'Difference') }} {{ signedDelta }}</span>
        <p v-if="treatment === 'keep'">
          {{ bi('本次仅核对数量，剩余记录保留原型号。', 'Quantities only. Retained records keep their original models.') }}
        </p>
        <ul>
          <li v-for="row in result.lines" :key="row.id ?? 'new'">
            {{ row.id === null ? bi('新增行', 'New row') : recordName(row.id) }} ·
            <span v-if="row.spec">{{ row.spec }} · </span>{{ row.quantity }} · {{ stateName(row.state) }}
          </li>
        </ul>
        <strong>{{ bi('全部记录试算合计', 'Trial total across all records') }} {{ result.total }}</strong>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue'
import { previewQuantityTrial, trialModelChoice, type TrialInput, type TrialLine } from '../../../services/integration/stockPreparation/quantityTrial'

const props = defineProps<{ before: number; after: number; isZh: boolean; oldSpec?: string; newSpec?: string }>()
const bi = (zh: string, en: string) => props.isZh ? zh : en
const independent = ref(false)
const incoming = ref(props.after)
const incomingSpec = ref(props.newSpec ?? '')
const firstLine = (): TrialLine => ({ id: 1, quantity: props.before, spec: props.oldSpec ?? '', state: 'unknown', included: false })
const lines = ref<TrialLine[]>([firstLine()])
let nextId = 2
const verified = ref(false)
const verificationId = useId()
const treatment = ref<TrialInput['treatment']>('unset')
const reductions = ref<Record<number, number>>({})
const states = ['unknown', 'open', 'completed'] as const
const stateLabels = {
  unknown: ['待核实', 'Unverified'], open: ['未完成', 'Open'], completed: ['已完成', 'Completed'],
} as const
const localized = ([zh, en]: readonly [string, string]) => bi(zh, en)
const stateName = (state: TrialLine['state']) => localized(stateLabels[state])
const recordName = (id: number) => bi(`记录 ${id}`, `Record ${id}`)
const fieldName = (id: number, zh: string, en: string) => `${recordName(id)} ${bi(zh, en)}`
const problems = {
  invalid: ['请用整数试算。对照数量和独立新增数须大于零，总需求可以为零。', 'Use whole numbers. Records and independent additions must be positive. Total demand can be zero.'],
  basis: ['请勾选属于同一需求的记录，或选择独立追加。', 'Select records belonging to the same demand or choose an independent addition.'],
  unknown: ['请先核实参与对照记录的完成状态。', 'Verify the status of each included record.'],
  verify: ['请核实单位、需求归属和数量含义后勾选确认。', 'Verify the units, demand and quantity meaning, then check the box.'],
  spec: ['请补全参与试算的型号。', 'Complete the models used in this trial.'],
  protected: ['该方案会影响已完成数量或型号，请保留完成行并调整试算条件。', 'This would affect completed quantities or models. Retain completed records and revise the trial.'],
  reduction: ['请逐行分配减量，合计须等于需要减少的数量。', 'Allocate the reduction across open records until it matches the required decrease.'],
} as const

const selected = computed(() => lines.value.filter(line => line.included))
const selectedQuantity = computed(() => selected.value.reduce((sum, line) => sum + line.quantity, 0))
const needsReductions = computed(() => !independent.value && incoming.value < selectedQuantity.value)
const modelChoice = computed(() => {
  if (independent.value || !Number.isSafeInteger(incoming.value) || incoming.value <= 0
    || selected.value.some(line => !line.spec.trim() || line.state === 'unknown')) return null
  const delta = incoming.value - selectedQuantity.value
  if (delta < 0 && Object.values(reductions.value).reduce((sum, qty) => sum + qty, 0) !== -delta) return null
  const retained = selected.value.filter(line => line.quantity > (reductions.value[line.id] ?? 0))
  return trialModelChoice(retained, delta, incomingSpec.value)
})
const modelLabel = computed(() => modelChoice.value === 'increase'
  ? bi('增量型号处理', 'Model for the increase')
  : bi('存量型号处理', 'Model for retained records'))
const preservesCompletedModel = computed(() => !independent.value && selected.value.some(line =>
  line.state === 'completed' && line.spec.trim() !== incomingSpec.value.trim()))
const result = computed(() => previewQuantityTrial({
  lines: lines.value, incoming: incoming.value, incomingSpec: incomingSpec.value,
  requireSpec: Boolean(props.oldSpec?.trim() || props.newSpec?.trim()),
  mode: independent.value ? 'independent' : 'compare', verified: verified.value,
  treatment: treatment.value, reductions: reductions.value,
}))
const signedDelta = computed(() => (result.value.delta ?? 0) > 0 ? `+${result.value.delta}` : result.value.delta)

// A changed baseline invalidates allocations, model decisions and the operator's verification.
watch([() => props.before, () => props.after, () => props.oldSpec, () => props.newSpec], () => {
  independent.value = false
  incoming.value = props.after
  incomingSpec.value = props.newSpec ?? ''
  lines.value = [firstLine()]
  nextId = 2
})
// An independent batch ends the previous comparison, even if the same records stay on screen.
watch(independent, (isIndependent) => {
  if (isIndependent) {
    for (const line of lines.value) line.included = false
  }
}, { flush: 'sync' })
watch([lines, incoming, incomingSpec, independent], () => {
  reductions.value = {}
}, { deep: true, flush: 'sync' })
watch(reductions, () => {
  treatment.value = 'unset'
  verified.value = false
}, { deep: true, flush: 'sync' })
watch(treatment, () => { verified.value = false }, { flush: 'sync' })

function addLine() {
  lines.value.push({ id: nextId++, quantity: NaN, spec: '', state: 'unknown', included: false })
}
function removeLine(id: number) {
  lines.value = lines.value.filter(line => line.id !== id)
}
function numberFrom(event: Event) {
  return (event.target as HTMLInputElement).valueAsNumber
}
function displayNumber(value: number | undefined) {
  return Number.isFinite(value) ? value : ''
}
function setReduction(id: number, event: Event) {
  const field = event.target as HTMLInputElement
  // An incomplete number such as "-" also has an empty value. Keep its NaN to invalidate the trial.
  if (field.value === '' && !field.validity.badInput) delete reductions.value[id]
  else reductions.value[id] = field.valueAsNumber
}
</script>

<style scoped>
.quantity-trial { display: grid; gap: .65rem; min-width: 0; padding: .85rem; border: 1px solid #b9ccdb; border-radius: .5rem; background: #f8fbfd; color: #23364a; overflow-wrap: anywhere; }
.quantity-trial header, .record-head { display: flex; gap: .4rem 1rem; align-items: center; flex-wrap: wrap; }
.quantity-trial header { justify-content: space-between; }
.quantity-trial p, .result ul { margin: 0; }
.quantity-trial p, .quantity-trial small { color: #465a6f; }
.choice { display: inline-flex; gap: .4rem; align-items: baseline; }
.choice input { flex: none; }
.record { min-width: 0; margin: 0; padding: .35rem .6rem .6rem; border: 1px solid #c7d4df; border-radius: .35rem; }
.record legend { padding: 0 .25rem; font-weight: 600; }
.record-head { margin-bottom: .4rem; }
.record-head button { margin-inline-start: auto; }
.fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(7rem, 100%), 1fr)); gap: .45rem; }
.fields label, .treatment { display: grid; gap: .2rem; min-width: 0; }
.fields input, .fields select, .treatment select { width: 100%; box-sizing: border-box; min-width: 0; }
.quantity-trial :is(button, input:not([type="checkbox"]), select) {
  color: inherit; font: inherit; border: 1px solid #c7d4e5; border-radius: 6px; padding: .4rem .55rem; background: #fff;
}
.quantity-trial :is(button, input, select):focus-visible { outline: 2px solid #2563eb; outline-offset: 2px; }
.quantity-trial .record-head button { cursor: pointer; color: #536681; background: none; border: none; padding: .25rem 0; }
.quantity-trial .add { cursor: pointer; justify-self: start; color: #1857bc; border-color: #aec8ee; }
.quantity-trial .record { background: #fff; }
.quantity-trial .choice input { accent-color: #2563eb; }
.quantity-trial .record legend { color: #334e6b; }
.quantity-trial .verify { padding-block: .35rem; }
.result { display: grid; gap: .3rem; padding: .6rem; border-inline-start: .2rem solid #34705c; background: #f2f8f4; }
.result ul { padding-inline-start: 1.3rem; }
</style>
