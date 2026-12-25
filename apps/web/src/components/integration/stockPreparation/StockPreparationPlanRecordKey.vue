<template>
  <template v-if="caption">
    <strong>{{ caption.part }}</strong>
    <span v-if="caption.parents.length" class="placement">{{ isZh ? '上级' : 'Under' }} · {{ caption.parents.join(' / ') }}</span>
    <details :key="value" class="source-key">
      <summary>{{ isZh ? '原始标识' : 'Source key' }}</summary>
      <code>{{ value }}</code>
    </details>
  </template>
  <strong v-else>{{ value }}</strong>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { planRecordCaption } from '../../../services/integration/stockPreparation/refreshChangePlan'

const props = defineProps<{ value: string; projectNo: string; isZh: boolean }>()
const caption = computed(() => planRecordCaption(props.value, props.projectNo.trim()))
</script>

<style scoped>
.placement, .source-key { display: block; font-size: 12px; color: var(--ms-text-2); overflow-wrap: anywhere; }
.source-key summary { width: fit-content; color: var(--ms-color-primary); cursor: pointer; }
.source-key code { display: block; max-width: 32ch; white-space: pre-wrap; }
strong { overflow-wrap: anywhere; }
</style>
