<template>
  <span v-if="dueText" class="tasks-row-due" :data-testid="`${prefix}-due`">{{ dueText }}</span>
  <strong v-if="overdue" class="tasks-row-overdue" :data-testid="`${prefix}-overdue`">{{ isZh ? TASKS_ZH.rowOverdue : TASKS_EN.rowOverdue }}</strong>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { TASKS_EN, TASKS_ZH } from '../../tasks/labels'
import type { TaskListItem } from '../../tasks/tasksApi'
import { formatViewerInstant } from '../../tasks/tasksDateDisplay'

const props = defineProps<{ row: TaskListItem; overdue: boolean; prefix: string }>()
const { isZh } = useLocale()
const dueText = computed(() => {
  if (props.row.due_time === null && props.row.due_date) return props.row.due_date
  return props.row.due_at ? formatViewerInstant(props.row.due_at, undefined, isZh.value ? 'zh-CN' : 'en-US') : ''
})
</script>

<style scoped>
.tasks-row-overdue {
  color: var(--el-color-danger-dark-2, #a52227);
}
</style>
