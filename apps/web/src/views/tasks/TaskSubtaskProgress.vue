<template>
  <span v-if="progress && (showEmpty || progress.total > 0)" data-testid="task-subtask-progress">{{
    (isZh ? TASKS_FMT_ZH : TASKS_FMT_EN).subtaskProgress(progress.done, progress.total)
  }}</span>
</template>

<script setup lang="ts">
import { useLocale } from '../../composables/useLocale'
import { TASKS_FMT_EN, TASKS_FMT_ZH } from '../../tasks/labels'
import type { SubtaskProgress } from '../../tasks/tasksApi'

defineProps<{ progress?: SubtaskProgress; showEmpty?: boolean }>()
const { isZh } = useLocale()
</script>
