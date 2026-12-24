<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  previewQuantityTrial, trialModelChoice, type TrialInput, type TrialLine,
} from '../../../src/services/integration/stockPreparation/quantityTrial'
import type { Followup } from './followup'

const props = defineProps<{ example: Followup; light?: boolean }>()
defineEmits<{ back: [] }>()
const incoming = ref(props.example.quantities[0]!)
const basis = ref('')
const treatment = ref<TrialInput['treatment']>('unset')
const reduction = ref<number | null>(null)
const verified = ref(false)
const secondState = ref<TrialLine['state']>(props.example.roleDone ? 'unknown' : 'open')
const active = computed(() => props.example.options.find(item => item.value === basis.value)?.value)
const lines = computed<TrialLine[]>(() => [
  { ...props.example.first, state: 'completed', id: 1, included: active.value === 'first' || active.value === 'both' },
  { ...props.example.second, state: secondState.value, id: 2, included: active.value === 'second' || active.value === 'both' },
])
const selected = computed(() => lines.value.filter(row => row.included))
const difference = computed(() => incoming.value - selected.value.reduce((sum, row) => sum + row.quantity, 0))
const canReduce = computed(() => difference.value < 0 && lines.value[1]?.included && secondState.value === 'open')
const modelChoice = computed(() => {
  if (difference.value < 0 && reduction.value !== -difference.value) return null
  const retained = selected.value.filter(row => row.id !== 2 || row.quantity !== reduction.value)
  return trialModelChoice(retained, difference.value, props.example.spec)
})
const result = computed(() => previewQuantityTrial({
  lines: lines.value, incoming: incoming.value, incomingSpec: props.example.spec, requireSpec: true,
  mode: active.value === 'new' ? 'independent' : 'compare', treatment: treatment.value,
  verified: verified.value, reductions: reduction.value === null ? {} : { 2: reduction.value },
}))
const messages = {
  basis: '先选本次数量对应的需求。无法判断时，请先找发起人核对。',
  unknown: '请先核实第 2 批的物料状态。填写进度不能代替完工记录。',
  protected: '已完成行的数量和型号都不能改。请重新核对数量范围或换型方式。',
  reduction: '请把减量分配到未完成行，合计须与应减数量一致。',
  spec: '请选择原有数量是否跟着换型。',
  verify: '请核实本次需求范围。勾选后可看多维表试算结果。',
  invalid: '请检查数量、型号和单位。',
}
function editReduction(event: Event) {
  const input = event.target as HTMLInputElement
  reduction.value = input.validity.badInput || input.value ? input.valueAsNumber : null
}
watch(() => props.example, example => {
  basis.value = ''
  incoming.value = example.quantities[0]!
  secondState.value = example.roleDone ? 'unknown' : 'open'
}, { flush: 'sync' })
watch([basis, incoming, secondState], () => {
  reduction.value = null
  treatment.value = 'unset'
  verified.value = false
}, { flush: 'sync' })
watch(reduction, () => {
  treatment.value = 'unset'
  verified.value = false
}, { flush: 'sync' })
watch(treatment, () => { verified.value = false }, { flush: 'sync' })
</script>

<template>
  <section class="surface follow">
    <div class="line">
      <h2>第 {{ example.batch }} 批试算 · {{ example.name }}</h2>
      <button class="link" data-testid="walk-follow-back" type="button" @click="$emit('back')">返回多维表</button>
    </div>
    <p class="explain">沿用你在第 2 批选择的{{ example.independent ? '独立追加' : '补差' }}。以下是假设收到的新数量，不写入多维表、待办或 BOM 快照。离开即清空试算。</p>
    <div class="prior">
      <div><small>第 1 批 · 已完成</small><strong>{{ example.first.spec }} · {{ example.first.quantity }} 件</strong></div>
      <div><small>第 2 批 · {{ example.independent ? '独立追加' : '补差' }}</small><strong>{{ example.second.spec }} · {{ example.second.quantity }} 件</strong></div>
      <div><small>当前多维表合计</small><strong>{{ example.total }} 件</strong></div>
    </div>
    <div class="controls">
      <label>假设第 {{ example.batch }} 批收到 {{ example.spec }}
        <select v-model.number="incoming" data-testid="walk-follow-incoming">
          <option v-for="quantity in example.quantities" :key="quantity" :value="quantity">{{ quantity }} 件</option>
        </select>
      </label>
      <label>本次数量对应哪项需求？
        <select v-model="basis" data-testid="walk-follow-basis">
          <option value="">请选择对照范围</option>
          <option v-for="option in example.options" :key="option.value" :value="option.value">{{ option.title }}</option>
        </select>
      </label>
    </div>
    <p class="hint">
      <template v-if="active === 'new'">原有两行都不动，本次数量全部作为新需求。</template>
      <template v-else-if="example.independent">两批是独立需求。选中哪一批，就只和那一批比较，另一批仍然有效。</template>
      <template v-else-if="example.first.spec !== example.second.spec">若 PLM 给的是全部型号合计，选两批同一需求。若只给 {{ example.spec }} 的数量，选仅该型号。{{ example.first.spec }} 已完成，不能改动。</template>
      <template v-else>第 2 批只补了差额。同一需求要与两批合计比较。</template>
    </p>
    <div v-if="example.roleDone || modelChoice || difference < 0" class="controls">
      <label v-if="example.roleDone">{{ light ? '第 2 批字段已填齐，物料状态如何？' : '第 2 批已办完岗位交接，物料状态如何？' }}
        <select v-model="secondState" data-testid="walk-follow-state">
          <option value="unknown">待核实</option><option value="completed">已完成</option><option value="open">未完成</option>
        </select>
      </label>
      <label v-if="modelChoice">已在表中的物料也要换型号吗？
        <select v-model="treatment" data-testid="walk-follow-treatment">
          <option value="unset">请选择型号处理方式</option>
          <option v-if="modelChoice === 'increase'" value="increment">仅新增数量使用 {{ example.spec }}</option>
          <option v-else value="keep">只改数量，原型号不变</option>
          <option value="all">对照范围内全部换成 {{ example.spec }}</option>
        </select>
      </label>
      <label v-if="canReduce">应减 {{ -difference }} 件，指定从第 2 批 {{ example.second.spec }} 减几件
        <input
          :value="reduction" type="number" min="0" step="1" :max="example.second.quantity"
          data-testid="walk-follow-reduce-2" @input="editReduction">
      </label>
      <p v-else-if="difference < 0" class="hint">应减 {{ -difference }} 件。只有已核实且未完成的对照行可以减量。</p>
    </div>
    <label class="verify">
      <input v-model="verified" type="checkbox" data-testid="walk-follow-verify" :disabled="!active">
      已核实单位均为件，{{ active === 'new' ? '本次数量是独立新增数' : '本次数量是所选范围的总数' }}。
    </label>
    <div aria-live="polite" role="status">
      <p v-if="result.problem" class="notice" :class="{ warn: verified }" data-testid="walk-follow-problem">{{ messages[result.problem] }}</p>
      <section v-else data-testid="walk-follow-result" class="result" aria-label="多维表试算结果">
        <div class="line">
          <h3>多维表试算 · 合计 {{ result.total }} 件</h3>
          <strong v-if="active === 'new'">独立追加 {{ incoming }} 件</strong>
          <strong v-else>对照 {{ result.basis }} 件 · {{ difference > 0 ? '补 ' + difference + ' 件' : difference < 0 ? '减 ' + (-difference) + ' 件' : '数量不变' }}</strong>
        </div>
        <div class="grid-wrap">
          <table class="ledger">
            <thead><tr><th>来源</th><th>型号</th><th>试算数量</th><th>本次变化</th><th>试算状态</th></tr></thead>
            <tbody>
              <tr
                v-for="row in result.lines" :key="row.id ?? 'new'" :data-testid="'walk-follow-row-' + (row.id ?? 'new')"
                :class="{ marked: row.id === null || (row.id === 2 && difference < 0) }">
                <th scope="row">第 {{ row.id ?? example.batch }} 批</th>
                <td data-name="型号">{{ row.spec }}</td>
                <td data-name="试算数量">{{ row.quantity }} 件</td>
                <td data-name="本次变化">{{ row.id === null ? '新增行' : row.id === 2 && difference < 0 ? '减 ' + (-difference) + ' 件' : '不变' }}</td>
                <td data-name="试算状态">{{ row.state === 'completed' ? '已完成' : row.id === 2 && example.roleDone ? (light ? '字段已填齐' : '岗位已办') : '待填写' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <small>只预览所选物料。{{ difference > 0 ? '新增行需单独填写，' : '' }}原行的备注、日期和提前周期不变。</small>
      </section>
    </div>
  </section>
</template>

<style scoped>
.follow { overflow-wrap: anywhere; }
.prior, .controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(215px, 100%), 1fr)); gap: 12px; }
.prior { background: #f4f7fc; border-radius: 9px; padding: 14px 18px; }
.prior strong { display: block; font-size: 18px; margin-top: 2px; }
.controls { margin-top: 16px; }
.controls label { display: grid; align-content: end; gap: 5px; font-weight: 500; }
.controls select, .controls input { width: 100%; min-width: 0; background: white; border: 1px solid #9bb1cb;
  border-radius: 7px; padding: 8px; }
.hint, .verify, .notice { font-size: 14px; color: #435b73; }
.hint { margin: 8px 0; }
.verify { margin: 18px 0 12px; display: flex; align-items: baseline; }
.verify input { flex-shrink: 0; align-self: flex-start; margin-top: 3px; }
.notice { padding: 12px; border-radius: 6px; background: #f4f7fb; }
.warn { color: #8d470d; background: #fff3e0; }
.result .line { color: #125d47; padding: 12px 0; }
.result h3 { margin: 0; font-size: 17px; }
.result small { display: block; margin-top: 8px; }
@media (max-width: 680px) {
  .prior { padding: 10px 12px; gap: 6px; }
  .prior > div { display: flex; justify-content: space-between; gap: 4px; flex-wrap: wrap; align-items: baseline; }
  .prior strong { font-size: 15px; }
}
</style>
