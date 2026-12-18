<template>
  <span class="tasks-group__column-moves">
    <button
      type="button"
      data-testid="tasks-group-column-up"
      data-column-move="up"
      :aria-label="fmt.groupsColumnMoveUpNamed(groupName)"
      :disabled="upDisabled"
      @click="emit('move', -1)"
    >{{ t.groupsMoveUp }}</button>
    <button
      type="button"
      data-testid="tasks-group-column-down"
      data-column-move="down"
      :aria-label="fmt.groupsColumnMoveDownNamed(groupName)"
      :disabled="downDisabled"
      @click="emit('move', 1)"
    >{{ t.groupsMoveDown }}</button>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { TASKS_EN, TASKS_FMT_EN, TASKS_FMT_ZH, TASKS_ZH } from '../../tasks/labels'

defineProps<{
  groupName: string
  upDisabled: boolean
  downDisabled: boolean
}>()

const emit = defineEmits<{ move: [step: -1 | 1] }>()
const { isZh } = useLocale()
const t = computed(() => (isZh.value ? TASKS_ZH : TASKS_EN))
const fmt = computed(() => (isZh.value ? TASKS_FMT_ZH : TASKS_FMT_EN))
</script>

<style scoped>
.tasks-group__column-moves {
  display: inline-flex;
  gap: 4px;
}
</style>
