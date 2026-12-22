<script setup lang="ts">
import { computed } from 'vue'
import { planInstant as instant, type StockPrepChangePlanView } from '../../../services/integration/stockPreparation/refreshChangePlan'

const props = defineProps<{
  plan: Pick<StockPrepChangePlanView, 'status' | 'confirmedAt' | 'writtenAt'>
  isZh: boolean
}>()

const events = computed(() => {
  const { confirmedAt, writtenAt, status } = props.plan
  const stamps = [{ label: props.isZh ? '原计划确认' : 'Original plan confirmed', raw: confirmedAt }]
  // Recovery can register a review long after the attempted write. This is
  // never evidence of delivery or of the time an individual cell changed.
  if (status === 'written') stamps.push({ label: props.isZh ? '进入待复核' : 'Registered for review', raw: writtenAt })
  const [confirmed, registered] = stamps.map(event => instant(event.raw))
  const reversed = confirmed && registered && confirmed > registered
  return stamps.map(({ label, raw }) => {
    const iso = reversed ? null : instant(raw)
    const missing = props.isZh ? '未记录' : 'Not recorded'
    const invalid = props.isZh ? '无法核实' : 'Unverified'
    const display = iso ? new Date(iso).toLocaleString(props.isZh ? 'zh-CN' : 'en-US') : raw == null ? missing : invalid
    return { label, iso, display }
  })
})
</script>

<template>
  <dl class="plan-timeline" data-testid="stock-prep-plan-timeline">
    <div v-for="event in events" :key="event.label">
      <dt>{{ event.label }}{{ event.iso ? (isZh ? '（本地时间）' : ' (local time)') : '' }}</dt>
      <dd>
        <time v-if="event.iso" :datetime="event.iso">{{ event.display }}</time>
        <span v-else>{{ event.display }}</span>
      </dd>
    </div>
  </dl>
</template>

<style scoped>
.plan-timeline { display: flex; flex-wrap: wrap; gap: 8px 24px; margin: 4px 0; font-size: 13px; line-height: 1.6; }
.plan-timeline dt { color: var(--ms-text-2, #53657d); }
.plan-timeline dd { margin: 0; font-weight: 600; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
</style>
