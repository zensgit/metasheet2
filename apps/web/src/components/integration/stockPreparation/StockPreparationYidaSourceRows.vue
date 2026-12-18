<template>
  <details class="sp-sources" :open="initiallyOpen">
    <summary data-testid="sp-source-toggle">
      <strong>本次推送记录</strong> · 已选 {{ selected.size }} / {{ rows.length }} 条
    </summary>
    <p v-if="!rows.length" role="status">当前没有可选记录。请关闭窗口，检查视图筛选条件或等待表格加载完成。</p>
    <template v-else>
      <p>仅显示当前视图已加载的可见记录。这里的选择不会改动表格勾选，关闭后清除。</p>
      <label>
        <input
          type="checkbox" data-testid="sp-source-all" :disabled="disabled"
          :checked="selected.size === rows.length" :indeterminate="selected.size > 0 && selected.size < rows.length"
          @change="change($event)"
        >
        全选当前可见记录
      </label>
      <div class="sp-sources__list" role="group" aria-label="选择本次推送记录">
        <label v-for="row in rows" :key="row.id">
          <input
            type="checkbox" :data-testid="'sp-source-row-' + row.id" :disabled="disabled"
            :checked="selected.has(row.id)" @change="change($event, row.id)"
          >
          <span>{{ row.label }} <small v-if="row.label !== row.id">{{ row.id }}</small></span>
        </label>
      </div>
    </template>
  </details>
</template>

<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  rows: readonly { id: string; label: string }[]
  selectedIds: readonly string[]
  disabled: boolean
}>()
const emit = defineEmits<{ select: [ids: string[]] }>()
const selected = computed(() => new Set(props.selectedIds))
const initiallyOpen = !props.selectedIds.length

function change(event: Event, id?: string) {
  if (props.disabled) return
  const checked = (event.currentTarget as HTMLInputElement).checked
  const chosen = props.rows.filter(row => {
    if (id === undefined || id === row.id) return checked
    return selected.value.has(row.id)
  })
  emit('select', chosen.map(row => row.id))
}
</script>

<style scoped>
.sp-sources { padding: 10px 12px; border: 1px solid var(--ms-border-light, #d5dae1); border-radius: 8px; }
.sp-sources p { margin: 6px 0; color: var(--ms-text-2); }
.sp-sources label { display: flex; align-items: center; gap: 8px; min-height: 34px; cursor: pointer; }
.sp-sources small { color: var(--ms-text-2); margin-left: 6px; }
.sp-sources__list { max-height: min(26vh, 240px); overflow: auto; overscroll-behavior: contain; }
.sp-sources__list label:hover, .sp-sources__list label:focus-within { background: var(--ms-bg-page); }
</style>
