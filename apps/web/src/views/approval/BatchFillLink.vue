<template>
  <RouterLink v-if="target" :to="target" class="batch-fill-link" data-testid="batch-fill-link" @click.stop>
    {{ isZh ? '打开本批填写' : 'Fill this batch' }}
  </RouterLink>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import type { UnifiedApprovalDTO } from '../../types/approval'
import { batchFillTarget } from './batchPost'

const props = defineProps<{ row: UnifiedApprovalDTO; isZh: boolean }>()
const target = computed(() => batchFillTarget(props.row))
</script>

<style scoped>
.batch-fill-link { display: inline-flex; min-height: 32px; align-items: center; font-size: 14px; font-weight: 600; color: var(--el-color-primary); }
.batch-fill-link:hover { text-decoration: underline; }
</style>
