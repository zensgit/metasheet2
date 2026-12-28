<template>
  <div class="history">
    <button ref="toggleButton" type="button" :aria-expanded="open" @click="open ? close() : read()">
      {{ open ? bi('收起历史方案', 'Hide plan history') : bi('查看历史方案', 'View plan history') }}
    </button>
    <template v-if="open">
      <p class="hint">
        {{ settingsOnly && !canSave
          ? bi('最多显示本单最近 10 个历史版本。选一个可以查看当时启用的方案。这里不还原当时的批次，也不会改动历史或本单副本。',
            'View up to 10 recent versions for this order. Pick one to see the plan that was active then. This does not reconstruct the old batch or change history or this order’s copies.')
          : settingsOnly
          ? bi('最多显示本单最近 10 个历史版本。选一个以前的方案，保存后重新启用。这里不还原当时的批次，也不会改动历史或本单副本。',
            'View up to 10 recent versions for this order. Pick an earlier plan. After you save, that plan is used again. This does not reconstruct the old batch or change history or this order’s copies.')
          : bi('最多显示本单最近 10 个历史版本。选择当时启用的方案，按现行分级方式试算本页数据。这里不还原当时的批次，也不会改动历史或本单副本。',
            'View up to 10 recent versions for this order. Select the plan active in a version to classify this page with today’s rules. This trial does not reconstruct the old batch or change history or this order’s copies.') }}
      </p>
      <p v-if="status === 'loading'" role="status">{{ bi('正在读取历史方案…', 'Loading plan history…') }}</p>
      <div v-else-if="status === 'changed'">
        <p role="alert">{{ bi('本单或其方案已更新，请重新读取本单后再查看历史。', 'The order or its plan changed. Reload this order to view its history.') }}</p>
        <button type="button" @click="emit('reload')">{{ bi('放弃本地修改并重读本单', 'Discard local edits and reload this order') }}</button>
      </div>
      <div v-else-if="status === 'error'">
        <p role="alert">{{ bi('暂时无法读取历史方案。', 'Plan history is unavailable.') }}</p>
        <button type="button" @click="retry">{{ bi('重读历史方案', 'Retry plan history') }}</button>
      </div>
      <p v-else-if="!entries.length" role="status">{{ bi('本单暂无可查看的历史方案。', 'No earlier plans are available for this order.') }}</p>
      <div v-else class="versions" role="group" :aria-label="bi('选择历史版本试算', 'Select a version to compare')">
        <button
          v-for="entry in entries" :key="entry.version" type="button"
          :aria-pressed="selectedVersion === entry.version" @click="emit('choose', entry)"
        >v{{ entry.version }} · {{ planLabel(entry.active) }}</button>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { MaterialRulesHistoryChangedError, type MaterialRulesHistoryEntry } from '../../../services/integration/stockPreparation/materialChangeRules'
import type { DispositionPlan } from '../../../services/integration/stockPreparation/materialDisposition'

const props = defineProps<{
  loadHistory: () => Promise<MaterialRulesHistoryEntry[]>
  isZh: boolean
  planLabel: (plan: DispositionPlan) => string
  selectedVersion: number | null
  /** This page has settings and no rows, so a history choice cannot classify page data. */
  settingsOnly?: boolean
  canSave?: boolean
}>()
const emit = defineEmits<{ choose: [entry: MaterialRulesHistoryEntry]; reload: [] }>()
const bi = (zh: string, en: string) => props.isZh ? zh : en
const toggleButton = ref<HTMLButtonElement>()
const open = ref(false)
const entries = shallowRef<MaterialRulesHistoryEntry[]>([])
const status = ref<'loading' | 'loaded' | 'error' | 'changed'>('loaded')
let generation = 0

function close() {
  generation++
  open.value = false
  entries.value = []
}
async function read() {
  const ticket = ++generation
  open.value = true
  status.value = 'loading'
  try {
    const result = await props.loadHistory()
    if (ticket === generation) {
      entries.value = result
      status.value = 'loaded'
    }
  } catch (error) {
    if (ticket === generation) status.value = error instanceof MaterialRulesHistoryChangedError ? 'changed' : 'error'
  }
}
function retry() {
  toggleButton.value?.focus()
  void read()
}
watch(() => props.loadHistory, close)
onBeforeUnmount(() => { generation++ })
</script>

<style scoped>
.history { display: grid; justify-items: start; gap: 8px; min-width: 0; }
.history p { margin: 0; }
.hint { color: var(--ms-text-2); font-size: .875rem; }
.versions { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; max-width: 100%; }
.history button { font: inherit; color: inherit; cursor: pointer; border: 1px solid var(--ms-border-light); border-radius: 5px; padding: 5px 10px; background: var(--ms-bg-page); max-width: 100%; overflow-wrap: anywhere; }
.history button[aria-pressed="true"] { border-color: var(--ms-color-primary); color: var(--ms-color-primary); box-shadow: inset 0 0 0 1px currentColor; }
.history button:focus-visible { outline: 2px solid var(--ms-color-primary); outline-offset: 2px; }
</style>
