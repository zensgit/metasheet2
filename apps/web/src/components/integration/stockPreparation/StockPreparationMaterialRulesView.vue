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
          {{ bi('切换项目', 'Switch project') }}
        </button>
      </template>
    </MetaMaterialChangeRules>
    <template v-else>
      <header>
        <h2>{{ bi('物料变更规则', 'Material change rules') }}</h2>
        <button v-if="projectNo" type="button" data-testid="stock-prep-material-rules-switch" @click="switchProject">
          {{ bi('切换项目', 'Switch project') }}
        </button>
      </header>
      <p v-if="loading" role="status">{{ bi('正在核对项目登记…', 'Checking project registration…') }}</p>
      <p v-else-if="unavailable" role="status" data-testid="stock-prep-material-rules-unavailable">
        {{ unavailable }}
        <button type="button" @click="load">{{ bi('重新核对', 'Check again') }}</button>
      </p>
      <label v-else>
        {{ bi('项目', 'Project') }}
        <select data-testid="stock-prep-material-rules-project" @change="selectProject">
          <option value="" disabled selected>{{ bi('请选择已登记的项目', 'Select a registered project') }}</option>
          <option v-for="item in choices" :key="item.projectNo" :value="item.projectNo">{{ item.projectNo }}</option>
        </select>
      </label>
    </template>
  </section>
</template>

<script setup lang="ts">
import { defineAsyncComponent, ref, watch } from 'vue'
import { useAuth } from '../../../composables/useAuth'
import { useStockPrepSessionGuard } from '../../../composables/useStockPrepSessionGuard'
import type { IntegrationScope } from '../../../services/integration/workbench'
import { isStockPreparationDispatchLocatorHandle } from '../../../services/integration/stockPreparation/bomSnapshotDiff'
import { createStockPreparationProjectTargetApi } from '../../../services/integration/stockPreparation/projectTarget'
import { canOpenStockPrepRefreshQueue } from '../../../services/integration/stockPreparation/workbenchAccess'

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
type Choice = { projectNo: string; sheetId: string }
const choices = ref<Choice[]>([])
let selected: Choice | undefined
let generation = 0

function confirmRuleLeave(): boolean {
  return editor.value?.confirmRuleLeave() ?? true
}
defineExpose({ confirmRuleLeave })

function switchProject() {
  if (allowed() && confirmRuleLeave()) emit('select-project-no', '')
}

function selectProject(event: Event) {
  if (!allowed() || loading.value || props.projectNo) return
  const value = (event.target as HTMLSelectElement).value
  selected = choices.value.find(item => item.projectNo === value)
  if (selected) emit('select-project-no', selected.projectNo)
}

async function load() {
  const own = ++generation
  const live = () => own === generation && allowed()
  const no = props.projectNo
  const api = createStockPreparationProjectTargetApi({ ...props.scope })
  choices.value = []
  sheetId.value = ''
  unavailable.value = ''
  loading.value = true
  try {
    if (!live()) return
    if (!no) {
      selected = undefined
      const { items } = await api.list(live)
      if (!live()) return
      // Even an archived registration pointing at the same sheet makes the reverse lookup ambiguous.
      const counts = new Map<string, number>()
      for (const item of items) if (item.sheetId) counts.set(item.sheetId, (counts.get(item.sheetId) ?? 0) + 1)
      for (const { projectNo, status, sheetId } of items) {
        if (status === 'active' && projectPattern.test(projectNo) && isStockPreparationDispatchLocatorHandle(sheetId)
          && counts.get(sheetId) === 1) choices.value.push({ projectNo, sheetId })
      }
      if (!choices.value.length) unavailable.value = bi('暂无可设置规则的已登记项目。', 'No registered project is available.')
      return
    }
    if (!projectPattern.test(no)) throw new Error('Invalid project')
    const target = await api.get(no, live)
    if (!live()) return
    if (target.status === 'archived') unavailable.value = bi('项目表已归档。', 'This project table is archived.')
    else if (target.status === 'absent') unavailable.value = bi('登记项目备料表后，可按项目调整规则。', 'Register the project table before editing its rules.')
    else if (target.status === 'active' && isStockPreparationDispatchLocatorHandle(target.sheetId)
      && (!selected || (selected.projectNo === no && selected.sheetId === target.sheetId))) {
      // The editor independently checks the reverse registration and the rules binding before saving.
      sheetId.value = target.sheetId
    } else throw new Error('Project registration changed')
  } catch {
    if (live()) unavailable.value = bi('暂时无法核实项目登记，请重试或切换项目。', 'Could not verify the registration. Retry or switch projects.')
  } finally {
    if (own === generation) loading.value = false
  }
}

watch([() => props.projectNo, () => props.scope.tenantId, () => props.scope.workspaceId], () => { void load() },
  { immediate: true, flush: 'sync' })
</script>

<style scoped>
.sp-rules { min-width: 0; padding: clamp(16px, 3vw, 28px); border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 10px; background: var(--ms-color-surface, #fff); color: var(--ms-text-1, #19283d); }
header, label { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; }
header { justify-content: space-between; margin-bottom: 1rem; }
h2 { margin: 0; font-size: 1.2rem; }
p { color: var(--ms-text-2, #596b82); }
button, select { min-height: 36px; max-width: 100%; padding: 6px 12px; background: var(--ms-color-surface, #fff); border: 1px solid var(--ms-border-light, #e3e9f1); border-radius: 6px; color: inherit; font: inherit; cursor: pointer; }
button { color: var(--sp-accent, #245dce); flex-shrink: 0; }
button:disabled { opacity: .55; cursor: default; }
button:focus-visible, select:focus-visible { outline: 2px solid var(--sp-accent, #245dce); outline-offset: 2px; }
.sp-rules :deep(.mt-material-rules > header) { flex-wrap: wrap; overflow-wrap: anywhere; }
</style>
