<template>
  <p data-steps-preview-row="true">{{ offer.row.map(({ fieldId, value }) => `${writeBackFieldName(fields, fieldId)}：${value ?? ''}`).join('；') }}</p>
  <slot />
  <table class="meta-row-changes" data-steps-preview-changes="true">
    <thead><tr><th>{{ isZh ? '字段' : 'Field' }}</th><th>{{ isZh ? '现在的值' : 'Now' }}</th><th>{{ after }}</th></tr></thead>
    <tbody>
      <tr v-for="change in offer.changes" :key="change.fieldId">
        <th scope="row">{{ writeBackFieldName(fields, change.fieldId) }}</th>
        <td>{{ change.current }}</td>
        <td>{{ change.value }}<span v-if="change.current === change.value">{{ isZh ? '（不变）' : ' (unchanged)' }}</span></td>
      </tr>
    </tbody>
  </table>
</template>

<script setup lang="ts">
import { useLocale } from '../../composables/useLocale'
import type { AutomationRowWriteBackOffer, RowFillResult } from '../api/client'
import { writeBackFieldName } from '../callConnectionStepView'

defineProps<{
  offer: Extract<AutomationRowWriteBackOffer | RowFillResult, { ready: true }>
  fields?: ReadonlyArray<{ id: string; name: string }>
  after: string
}>()
const { isZh } = useLocale()
</script>

<style scoped>
.meta-row-changes { border-collapse: collapse; font-size: 13px; overflow-wrap: anywhere; }
.meta-row-changes th, .meta-row-changes td { border: 1px solid var(--ms-border); padding: 4px 8px; text-align: left; white-space: pre-wrap; }
.meta-row-changes span { color: var(--ms-text-2); }
</style>
