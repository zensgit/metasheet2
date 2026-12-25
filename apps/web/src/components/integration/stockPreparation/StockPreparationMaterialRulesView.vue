<template>
  <section v-if="!expired" class="sp-rules" data-testid="stock-prep-material-rules-view">
    <MetaMaterialChangeRules
      v-if="sheetId"
      ref="editor"
      :key="JSON.stringify([scope.tenantId, scope.workspaceId, projectNo, sheetId])"
      :sheet-id="sheetId"
      :expected-project-no="projectNo"
      :scope="scope"
      :is-zh="isZh"
      inline
    >
      <template #actions="{ saving }">
        <button type="button" data-testid="stock-prep-material-rules-switch" :disabled="saving" @click="switchProject">
          {{ bi('返回清单', 'Back to the list') }}
        </button>
      </template>
    </MetaMaterialChangeRules>
    <template v-else>
      <header>
        <h2>{{ bi('物料变更规则', 'Material change rules') }}</h2>
        <button v-if="projectNo" type="button" data-testid="stock-prep-material-rules-switch" @click="switchProject">
          {{ bi('返回清单', 'Back to the list') }}
        </button>
      </header>
      <p v-if="loading" role="status">{{ projectNo
        ? bi('正在核对项目登记…', 'Checking project registration…') : bi('正在读取规则清单…', 'Loading the list of rules…') }}</p>
      <p v-else-if="unavailable" role="status" data-testid="stock-prep-material-rules-unavailable">
        {{ unavailable }}
        <button type="button" @click="load">{{ bi('重新核对', 'Check again') }}</button>
      </p>
      <div v-else data-testid="stock-prep-material-change-rules-usage">
        <p>{{ bi('每张备料表各存一份规则。修改只影响这一张表；不同表里同名的方案互不相关。',
          'Each sheet keeps its own copy of the rules. A change affects that sheet only, even when another sheet has a plan with the same name.') }}</p>
        <div class="filters">
          <label>
            {{ bi('项目', 'Project') }}
            <input
              v-model="search" type="search" autocomplete="off" data-testid="stock-prep-material-rules-search"
              :placeholder="bi('输入项目号', 'Project number')">
          </label>
          <label>
            {{ bi('方案', 'Plan') }}
            <select v-model="planFilter" data-testid="stock-prep-material-rules-plan">
              <option value="">{{ bi('全部方案', 'All plans') }}</option>
              <option v-for="plan in planOptions" :key="plan.name" :value="plan.name">{{ displayName(plan) }}</option>
            </select>
          </label>
        </div>
        <p v-if="!visibleRows.length" role="status">{{ bi('没有符合条件的备料表。', 'No sheet matches.') }}</p>
        <div v-else class="usage">
          <table :aria-label="bi('各备料表使用的规则方案', 'Rule plan used by each sheet')">
            <thead><tr>
              <th scope="col">{{ bi('项目', 'Project') }}</th>
              <th scope="col">{{ bi('使用的方案', 'Plan in use') }}</th>
              <th scope="col">{{ bi('状态', 'Status') }}</th>
              <th scope="col">{{ bi('操作', 'Action') }}</th>
            </tr></thead>
            <tbody>
              <tr v-for="row in visibleRows" :key="row.projectNo" data-testid="stock-prep-material-rules-row">
                <th scope="row">{{ row.projectNo }}</th>
                <td>
                  <template v-if="row.plan">
                    {{ planText(row) }}
                    <small v-if="renamed(row.plan)">{{ basedOn(row.plan) }}</small>
                    <small v-if="otherCopies(row).length">{{ bi('本表另存的方案', 'Also saved with this sheet') }} · {{ otherCopies(row).join(bi('、', ', ')) }}</small>
                  </template>
                  <template v-else>{{ bi('无法读取', 'Unreadable') }}</template>
                </td>
                <td>{{ statusText(row) }}</td>
                <td>
                  <span v-if="locked(row)">{{ locked(row) }}</span>
                  <button
                    v-else type="button" data-testid="stock-prep-material-rules-open"
                    :aria-label="openText + ' · ' + row.projectNo" @click="openRow(row)"
                  >{{ openText }}</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue'
import { useAuth } from '../../../composables/useAuth'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { isStockPreparationDispatchLocatorHandle } from '../../../services/integration/stockPreparation/bomSnapshotDiff'
import { englishPresetNames, listMaterialRulesUsage, type MaterialRulesUsageRow } from '../../../services/integration/stockPreparation/materialChangeRules'
import { defaultPlan } from '../../../services/integration/stockPreparation/materialDisposition'
import { createStockPreparationProjectTargetApi } from '../../../services/integration/stockPreparation/projectTarget'
import { canOpenStockPrepRefreshQueue, satisfiesStockPrepAccess, STOCK_PREP_ADMIN } from '../../../services/integration/stockPreparation/workbenchAccess'

const MetaMaterialChangeRules = defineAsyncComponent(() => import('../../../multitable/components/MetaMaterialChangeRules.vue'))
const props = defineProps<{ scope: IntegrationScope; projectNo: string; isZh: boolean }>()
const emit = defineEmits<{ (e: 'select-project-no', projectNo: string): void }>()
const bi = (zh: string, en: string) => props.isZh ? zh : en
const auth = useAuth()
const { current, expired } = useStockPrepSessionGuard()
const allowed = () => current() && canOpenStockPrepRefreshQueue(auth.getAccessSnapshot())
const projectPattern = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,79}$/
const editor = ref<InstanceType<typeof MetaMaterialChangeRules>>()
const loading = ref(false)
const unavailable = ref('')
const sheetId = ref('')
const rows = ref<MaterialRulesUsageRow[]>([])
const search = ref('')
const planFilter = ref('')
let selected: MaterialRulesUsageRow | undefined
let generation = 0

function confirmRuleLeave(): boolean {
  return editor.value?.confirmRuleLeave() ?? true
}
defineExpose({ confirmRuleLeave })

function switchProject() {
  if (allowed() && confirmRuleLeave()) emit('select-project-no', '')
}

type UsagePlan = NonNullable<MaterialRulesUsageRow['plan']>
// The server decides who may save. Someone who may only read is not promised an edit here.
const openText = computed(() => satisfiesStockPrepAccess(auth.getAccessSnapshot(), STOCK_PREP_ADMIN)
  ? bi('修改规则', 'Edit rules') : bi('查看规则', 'View rules'))
const planOptions = computed(() => [...new Map(rows.value.flatMap(row => row.plan ? [[row.plan.name, row.plan] as const] : [])).values()])
const visibleRows = computed(() => {
  const text = search.value.trim().toLowerCase()
  return rows.value.filter(row => row.projectNo.toLowerCase().includes(text)
    && (!planFilter.value || row.plan?.name === planFilter.value))
})
function renamed(plan: UsagePlan) {
  return plan.name !== defaultPlan(plan.preset).name
}
function displayName(plan: UsagePlan) {
  return renamed(plan) ? plan.name : bi(plan.name, englishPresetNames[plan.preset])
}
const adjustedText = () => bi('（已调整）', ' (adjusted)')
function planText(row: MaterialRulesUsageRow) {
  const plan = row.plan!
  // A renamed plan is compared on the line below its name, next to the built-in it is based on.
  return displayName(plan) + (row.version === 0 ? bi('（默认）', ' (default)')
    : plan.adjusted && !renamed(plan) ? adjustedText() : '')
}
function basedOn(plan: UsagePlan) {
  return bi('基于' + defaultPlan(plan.preset).name, 'Based on ' + englishPresetNames[plan.preset])
    + (plan.adjusted ? adjustedText() : '')
}
function otherCopies(row: MaterialRulesUsageRow) {
  return row.copies.filter(name => name !== row.plan?.name)
}
function statusText(row: MaterialRulesUsageRow) {
  return row.status === 'active' ? bi('使用中', 'Active') : row.status === 'archived' ? bi('已归档', 'Archived') : bi('未知', 'Unknown')
}
/** Why this row cannot open the editor. The editor makes the same checks again before it reads or saves. */
function locked(row: MaterialRulesUsageRow): string {
  if (!row.plan) return bi('规则内容无法读取，不能修改', 'The rules cannot be read or edited')
  if (row.status === 'archived') return bi('已归档，只读', 'Archived, read only')
  // Even an archived registration pointing at the same sheet makes the reverse lookup ambiguous.
  if (row.shared) return bi('多个项目登记了同一张表，不能按项目修改', 'Several projects share this sheet, so its rules cannot be edited by project')
  if (row.status !== 'active' || !projectPattern.test(row.projectNo) || !isStockPreparationDispatchLocatorHandle(row.sheetId)) {
    return bi('项目登记不完整，不能修改', 'The registration is incomplete, so the rules cannot be edited')
  }
  return ''
}
function openRow(row: MaterialRulesUsageRow) {
  if (!allowed() || loading.value || props.projectNo || locked(row)) return
  selected = row
  emit('select-project-no', row.projectNo)
}

async function load() {
  const own = ++generation
  const live = () => own === generation && allowed()
  const no = props.projectNo
  rows.value = []
  sheetId.value = ''
  unavailable.value = ''
  loading.value = true
  try {
    if (!live()) return
    if (!no) {
      selected = undefined
      const usage = await listMaterialRulesUsage({ ...props.scope }, live)
      if (!live()) return
      rows.value = usage
      if (!usage.some(row => row.plan?.name === planFilter.value)) planFilter.value = ''
      if (!usage.length) unavailable.value = bi('还没有已登记的项目备料表。', 'No project sheet is registered yet.')
      return
    }
    if (!projectPattern.test(no)) throw new Error('Invalid project')
    const target = await createStockPreparationProjectTargetApi({ ...props.scope }).get(no, live)
    if (!live()) return
    if (target.status === 'archived') unavailable.value = bi('项目表已归档。', 'This project table is archived.')
    else if (target.status === 'absent') unavailable.value = bi('登记项目备料表后，可按项目调整规则。', 'Register the project table before editing its rules.')
    else if (target.status === 'active' && isStockPreparationDispatchLocatorHandle(target.sheetId)
      && (!selected || (selected.projectNo === no && selected.sheetId === target.sheetId))) {
      // The editor independently checks the reverse registration and the rules binding before saving.
      sheetId.value = target.sheetId
    } else throw new Error('Project registration changed')
  } catch {
    if (live()) unavailable.value = no
      ? bi('暂时无法核实项目登记，请重试或返回清单。', 'Could not verify the registration. Retry or go back to the list.')
      : bi('暂时无法读取规则清单，请重试。', 'Could not load the list of rules. Try again.')
  } finally {
    if (own === generation) loading.value = false
  }
}

watch([() => props.projectNo, () => props.scope.tenantId, () => props.scope.workspaceId], () => { void load() },
  { immediate: true, flush: 'sync' })
</script>

<style scoped>
.sp-rules { min-width: 0; padding: clamp(16px, 3vw, 28px); border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 10px; background: var(--ms-color-surface, #fff); color: var(--ms-text-1, #19283d); }
header, label, .filters { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
header { justify-content: space-between; margin-bottom: 1rem; }
h2 { margin: 0; font-size: 1.2rem; }
p { color: var(--ms-text-2, #596b82); }
.usage { margin-top: 1rem; overflow-x: auto; }
table { width: 100%; border-collapse: collapse; }
th, td { padding: 10px 8px; border-bottom: 1px solid var(--ms-border-light, #e3e9f1); text-align: start; vertical-align: top; overflow-wrap: anywhere; }
thead th { color: var(--ms-text-2, #596b82); font-weight: 500; white-space: nowrap; }
small { display: block; color: var(--ms-text-2, #596b82); }
input { cursor: text; }
button, select, input { min-height: 36px; max-width: 100%; padding: 6px 12px; background: var(--ms-color-surface, #fff); border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 6px; color: inherit; font: inherit; cursor: pointer; }
button { color: var(--sp-accent, #245dce); flex-shrink: 0; }
button:disabled { opacity: .55; cursor: default; }
button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid var(--sp-accent, #245dce); outline-offset: 2px; }
.sp-rules :deep(.mt-material-rules > header) { flex-wrap: wrap; overflow-wrap: anywhere; }
</style>
