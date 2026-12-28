<template>
  <section v-if="!expired" class="sp-rules" data-testid="stock-prep-material-rules-view">
    <p data-testid="stock-prep-material-rules-batch-note">{{ bi(
      '这些规则只在开启了分批拉取的项目里使用。没开启的项目也可以先保存规则，但拉取后不会按规则逐项核对。',
      'These rules are used only on projects with batched pulls turned on. You can already save rules for the others, but their pulls are not checked item by item against them.') }}</p>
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
      <!-- Kept mounted while the list of sheets loads or fails: it may hold an unsaved plan. -->
      <template v-if="!projectNo">
        <StockPreparationRulePlanLibrary
          v-if="library"
          ref="libraryView"
          :key="JSON.stringify([scope.tenantId, scope.workspaceId])"
          :scope="scope"
          :is-zh="isZh"
          :can-edit="library.canSet"
          :plans="library.items"
          :rows="rows"
          @changed="libraryChanged"
          @read-error="accessLost"
          @apply="openApply"
        />
        <p v-if="libraryProblem" role="status" class="library-problem" data-testid="stock-prep-rule-plans-unavailable">
          {{ tr(libraryProblem) }}
          <template v-if="library">{{ bi('上面显示的是之前读到的内容。', 'The plans shown are from the last successful read.') }}</template>
          <button type="button" :disabled="libraryLoading" @click="loadLibrary">{{ bi('重新读取公共方案', 'Read the shared plans again') }}</button>
        </p>
        <p v-else-if="!library" role="status">{{ bi('正在读取公共方案…', 'Loading the shared plans…') }}</p>
        <StockPreparationRulePlanApply
          v-if="applying"
          ref="applyView"
          :key="JSON.stringify([scope.tenantId, scope.workspaceId, applying.id])"
          :scope="scope"
          :is-zh="isZh"
          :can-edit="library?.canSet ?? false"
          :plan="applying"
          :rows="rows"
          :locked-reason="locked"
          @done="refreshAll"
          @close="closeApply"
        />
      </template>
      <p v-if="loading" role="status">{{ projectNo
        ? bi('正在核对项目登记…', 'Checking project registration…') : bi('正在读取规则清单…', 'Loading the list of rules…') }}</p>
      <p v-else-if="unavailable" role="status" data-testid="stock-prep-material-rules-unavailable">
        {{ unavailable }}
        <button type="button" @click="load">{{ bi('重新核对', 'Check again') }}</button>
      </p>
      <div v-else data-testid="stock-prep-material-change-rules-usage">
        <h3>{{ bi('各备料表的规则', 'Rules of each sheet') }}</h3>
        <p>{{ bi('每张备料表各存一份规则。修改公共方案不会自动改动任何备料表，需要时再应用到选中的表。',
          'Each sheet keeps its own copy of the rules. Changing a shared plan never changes a sheet by itself. Apply it to the sheets you choose when needed.') }}</p>
        <p v-if="usageStale" role="status" data-testid="stock-prep-material-rules-stale">
          {{ bi('清单没有刷新成功，下面是之前读到的内容。', 'The list could not be refreshed. It shows the last successful read.') }}
          <button type="button" @click="refreshUsage">{{ bi('刷新清单', 'Refresh the list') }}</button>
        </p>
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
              <th scope="col">{{ bi('与公共方案', 'Shared plan') }}</th>
              <th scope="col">{{ bi('状态', 'Status') }}</th>
              <th scope="col">{{ bi('操作', 'Action') }}</th>
            </tr></thead>
            <tbody>
              <tr v-for="row in visibleRows" :key="row.projectNo" data-testid="stock-prep-material-rules-row">
                <th scope="row">{{ row.projectNo }}</th>
                <td>
                  <template v-if="row.plan">
                    {{ planText(row) }}
                    <small v-if="isRenamedPlan(row.plan)">{{ basedOn(row.plan) }}</small>
                    <small v-if="otherCopies(row).length">{{ bi('本表另存的方案', 'Also saved with this sheet') }} · {{ otherCopies(row).join(bi('、', ', ')) }}</small>
                  </template>
                  <template v-else>{{ bi('无法读取', 'Unreadable') }}</template>
                </td>
                <td>{{ row.plan ? tr(originText(row.origin)) : bi('未知', 'Unknown') }}</td>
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
import { computed, defineAsyncComponent, ref, shallowRef, watch } from 'vue'
import { useAuth } from '../../../composables/useAuth'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { isStockPreparationDispatchLocatorHandle } from '../../../services/integration/stockPreparation/bomSnapshotDiff'
import { StockPreparationConfirmApiError } from '../../../services/integration/stockPreparation/confirmApi'
import { listMaterialRulesUsage, type MaterialRulesUsageRow } from '../../../services/integration/stockPreparation/materialChangeRules'
import { listRulePlans, type RulePlanItem, type RulePlanList } from '../../../services/integration/stockPreparation/materialRulePlans'
import { createStockPreparationProjectTargetApi } from '../../../services/integration/stockPreparation/projectTarget'
import { canOpenStockPrepRefreshQueue, satisfiesStockPrepAccess, STOCK_PREP_ADMIN } from '../../../services/integration/stockPreparation/workbenchAccess'
import StockPreparationRulePlanApply from './StockPreparationRulePlanApply.vue'
import StockPreparationRulePlanLibrary from './StockPreparationRulePlanLibrary.vue'
import { isRenamedPlan, originText, planBasis, planDisplayName, serverRefusalText, type RulePlanText } from './rulePlanText'

const MetaMaterialChangeRules = defineAsyncComponent(() => import('../../../multitable/components/MetaMaterialChangeRules.vue'))
const props = defineProps<{ scope: IntegrationScope; projectNo: string; isZh: boolean }>()
const emit = defineEmits<{ (e: 'select-project-no', projectNo: string): void }>()
const bi = (zh: string, en: string) => props.isZh ? zh : en
const tr = (text: RulePlanText) => bi(...text)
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
const usageStale = ref(false)
const libraryView = ref<InstanceType<typeof StockPreparationRulePlanLibrary>>()
const applyView = ref<InstanceType<typeof StockPreparationRulePlanApply>>()
const library = shallowRef<RulePlanList>()
const libraryLoading = ref(false)
const libraryProblem = shallowRef<RulePlanText>()
/** The plan being copied into sheets, as last read. Kept if a later read fails, with the results on screen. */
const applying = shallowRef<RulePlanItem>()
let selected: MaterialRulesUsageRow | undefined
let generation = 0
let usageRun = 0
let libraryRun = 0

function confirmRuleLeave(): boolean {
  // A running copy is asked first: it refuses without a question.
  return (applyView.value?.confirmRuleLeave() ?? true)
    && (libraryView.value?.confirmRuleLeave() ?? true)
    && (editor.value?.confirmRuleLeave() ?? true)
}
defineExpose({ confirmRuleLeave })
const unsaved = computed(() => Boolean(libraryView.value?.unsaved || applyView.value?.running))
function warnBeforeUnload(event: BeforeUnloadEvent) {
  if (!unsaved.value || !current()) return
  event.preventDefault()
  event.returnValue = true
}
watch(unsaved, (protect, _previous, onCleanup) => {
  if (!protect) return
  window.addEventListener('beforeunload', warnBeforeUnload)
  onCleanup(() => window.removeEventListener('beforeunload', warnBeforeUnload))
})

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
const displayName = (plan: UsagePlan) => tr(planDisplayName(plan))
const adjustedText = () => bi('（已调整）', ' (adjusted)')
function planText(row: MaterialRulesUsageRow) {
  const plan = row.plan!
  // A renamed plan is compared on the line below its name, next to the built-in it is based on.
  return displayName(plan) + (row.version === 0 ? bi('（默认）', ' (default)')
    : plan.adjusted && !isRenamedPlan(plan) ? adjustedText() : '')
}
function basedOn(plan: UsagePlan) {
  return tr(planBasis(plan)) + (plan.adjusted ? adjustedText() : '')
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
  if (!allowed() || loading.value || props.projectNo || locked(row) || !confirmRuleLeave()) return
  selected = row
  emit('select-project-no', row.projectNo)
}

function showUsage(usage: MaterialRulesUsageRow[]) {
  rows.value = usage
  usageStale.value = false
  if (!usage.some(row => row.plan?.name === planFilter.value)) planFilter.value = ''
}

/** Both lists require the same read permission. A late answer from either must not undo the refusal. */
function accessLost(error: unknown): boolean {
  if (!(error instanceof StockPreparationConfirmApiError) || error.status !== 403) return false
  generation++
  libraryRun++
  loading.value = libraryLoading.value = false
  library.value = applying.value = undefined
  rows.value = []
  usageStale.value = false
  const message = serverRefusalText(error)!
  libraryProblem.value = message
  unavailable.value = tr(message)
  return true
}

/** Read the list again behind the page. Any other failure keeps the rows on screen and says so. */
async function refreshUsage() {
  // Nothing is listed yet, or a full read is already under way.
  if (loading.value || unavailable.value || props.projectNo) return
  const list = generation
  const own = ++usageRun
  const live = () => list === generation && own === usageRun && allowed()
  try {
    const usage = await listMaterialRulesUsage({ ...props.scope }, live)
    if (live()) showUsage(usage)
  } catch (error) {
    if (live() && !accessLost(error)) usageStale.value = true
  }
}

/** The library is read apart from the list of sheets, so neither failure hides the other. */
async function loadLibrary() {
  const own = ++libraryRun
  const live = () => own === libraryRun && allowed()
  if (props.projectNo || !live()) return
  libraryLoading.value = true
  try {
    const list = await listRulePlans({ ...props.scope }, live)
    if (!live()) return
    library.value = list
    libraryProblem.value = undefined
    applying.value = list.items.find(item => item.id === applying.value?.id) ?? applying.value
  } catch (error) {
    if (live() && !accessLost(error)) libraryProblem.value = serverRefusalText(error) ?? ['公共方案暂时无法读取，请重试。', 'The shared plans cannot be read right now. Try again.']
  } finally {
    if (own === libraryRun) libraryLoading.value = false
  }
}
function refreshAll(readError?: unknown) {
  if (accessLost(readError)) return
  void loadLibrary()
  void refreshUsage()
}
function libraryChanged(items: RulePlanItem[]) {
  const list = library.value
  if (list) {
    const known = new Map(list.items.map(item => [item.id, item]))
    for (const item of items) if (item.version >= (known.get(item.id)?.version ?? 0)) known.set(item.id, item)
    library.value = { ...list, items: [...known.values()] }
  }
  refreshAll()
}
function openApply(planId: string) {
  const item = library.value?.items.find(entry => entry.id === planId)
  if (!item || !library.value?.canSet || !(applyView.value?.confirmRuleLeave() ?? true)) return
  applying.value = item
}
function closeApply() {
  applying.value = undefined
  libraryView.value?.focusHeading()
}

async function load() {
  const own = ++generation
  const live = () => own === generation && allowed()
  const no = props.projectNo
  rows.value = []
  sheetId.value = ''
  unavailable.value = ''
  usageStale.value = false
  loading.value = true
  try {
    if (!live()) return
    if (!no) {
      selected = undefined
      const usage = await listMaterialRulesUsage({ ...props.scope }, live)
      if (!live()) return
      showUsage(usage)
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
  } catch (error) {
    if (!live() || (!no && accessLost(error))) return
    unavailable.value = no
      ? bi('暂时无法核实项目登记，请重试或返回清单。', 'Could not verify the registration. Retry or go back to the list.')
      : bi('暂时无法读取规则清单，请重试。', 'Could not load the list of rules. Try again.')
  } finally {
    if (own === generation) loading.value = false
  }
}

watch([() => props.projectNo, () => props.scope.tenantId, () => props.scope.workspaceId], () => {
  library.value = undefined
  libraryProblem.value = undefined
  applying.value = undefined
  void load()
  void loadLibrary()
},
  { immediate: true, flush: 'sync' })
</script>

<style scoped>
/* Map the embedded rule editor’s surface and text aliases to the application tokens. */
.sp-rules { --ms-color-surface: var(--ms-bg-card); --ms-bg-surface: var(--ms-bg-card); --ms-color-text: var(--ms-text-1); min-width: 0; padding: var(--ms-space-4); border: 1px solid var(--ms-border-light); border-radius: 10px; background: var(--ms-bg-card); color: var(--ms-text-1); }
header, label, .filters { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
label { min-width: 0; max-width: 100%; }
header { justify-content: space-between; margin-bottom: 1rem; }
h2 { margin: 0; font-size: var(--ms-font-size-page-title); }
h3 { margin: 1.5rem 0 0; font-size: var(--ms-font-size-section-title); }
.library-problem, .plan-apply { margin-top: 1rem; }
p { color: var(--ms-text-2, #596b82); }
.usage { margin-top: 1rem; overflow-x: auto; }
table { width: 100%; min-width: 38rem; border-collapse: collapse; }
th, td { padding: 10px 8px; border-bottom: 1px solid var(--ms-border-light, #e3e9f1); text-align: start; vertical-align: top; overflow-wrap: anywhere; }
thead th { color: var(--ms-text-2, #596b82); font-weight: 500; }
thead th, td:nth-child(4) { white-space: nowrap; }
small { display: block; color: var(--ms-text-2, #596b82); }
input { cursor: text; }
button, select, input { min-height: 36px; max-width: 100%; padding: 6px 12px; background: var(--ms-color-surface, #fff); border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 6px; color: inherit; font: inherit; cursor: pointer; }
button { color: var(--sp-accent, #245dce); flex-shrink: 0; }
button:disabled { opacity: .55; cursor: default; }
button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid var(--sp-accent, #245dce); outline-offset: 2px; }
.sp-rules :deep(.mt-material-rules > header) { flex-wrap: wrap; overflow-wrap: anywhere; }
</style>
