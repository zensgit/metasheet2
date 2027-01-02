<template>
  <div class="mt-batch-rows" :class="{ 'mt-batch-rows--refused': refused }" :role="refused ? 'alert' : 'status'" data-testid="batch-rows-banner">
    <div class="mt-batch-rows__copy">
      <strong>{{ title }}</strong>
      <span v-if="hint" data-testid="batch-rows-hint">{{ hint }}</span>
    </div>
    <MtButton size="sm" data-testid="batch-rows-show-all" @click="emit('show-all')">{{ tr('查看整张表', 'Show the whole table') }}</MtButton>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { MtButton } from '../ui'

const props = defineProps<{
  isZh: boolean
  /** The server would not show this batch. Nothing is listed, and the whole table is one click away. */
  refused?: boolean
  /** Some original members are no longer readable. Their number is deliberately unknown. */
  partial?: boolean
  /** Rows the grid shows now, null while they are being read or could not be read. */
  shown: number | null
  /** How many records of the batch this reader can read, null while unknown. */
  total: number | null
}>()
const emit = defineEmits<{ (event: 'show-all'): void }>()
const tr = (zh: string, en: string) => props.isZh ? zh : en

const title = computed(() => {
  if (props.refused) return tr('无法只显示本批记录：这批记录不存在、其中有记录已删除，或您不能查看。', 'This batch cannot be shown: it does not exist, one of its records was deleted, or you may not view it.')
  if (props.shown === null) return tr('正在查看本批记录', 'Viewing this batch')
  if (props.partial || props.total === null) return tr(`正在查看本批记录：当前显示 ${props.shown} 条`, `Viewing this batch: ${props.shown} shown`)
  return tr(`正在查看本批记录：本批 ${props.total} 条，当前显示 ${props.shown} 条`, `Viewing this batch: ${props.total} in the batch, ${props.shown} shown`)
})
const hint = computed(() => {
  if (props.refused || props.shown === null) return ''
  if (props.partial) return tr('部分行已删除或当前不能查看', 'Some rows were deleted or are no longer visible to you.')
  if (props.total === null) return ''
  const missing = props.total - props.shown
  return missing > 0 ? tr(`其余 ${missing} 条被筛选或搜索隐藏。`, `The other ${missing} are hidden by a filter or search.`) : ''
})
</script>

<style scoped>
.mt-batch-rows {
  margin: 8px 16px 0; padding: 8px 12px; border: 1px solid #b3d8ff; border-radius: 10px; background: #ecf5ff;
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
}
.mt-batch-rows--refused { border-color: #f3d08a; background: #fff7e6; }
.mt-batch-rows__copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.mt-batch-rows__copy span { font-size: 12px; line-height: 1.4; color: #606266; }
</style>
