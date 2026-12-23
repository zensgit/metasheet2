<!--
  The line `其他时区：东京 12/21 10:00 – 19:00 · 纽约 12/20 20:00 – 12/21 05:00` under a main attendance
  time: the overview clock, or a request's requested times. The organization chose the zones; they
  are display only. The strings come from `otherZoneItems`; this component only decides where a line
  may break: between two items, else after the dash of one item, never inside a date or a time.
  Hosts pass a class for size and colour only.
-->
<template>
  <p v-if="rows.length" class="attendance-other-zones" data-attendance-other-zones>
    {{ isZh ? '其他时区：' : 'Other zones: ' }}<template
      v-for="(parts, index) in rows"
      :key="index"
    >{{ index > 0 ? ' ' : '' }}<span class="attendance-other-zones__item" data-attendance-other-zone><template
      v-for="(part, end) in parts"
      :key="end"
    >{{ end > 0 ? ' ' : '' }}<span class="attendance-other-zones__time">{{ part }}</span></template></span></template>
  </p>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { AttendanceOtherZoneItem } from './attendanceCompanyZoneDisplay'

const props = defineProps<{ items: readonly AttendanceOtherZoneItem[] | null, isZh: boolean }>()

/** Per zone, its unbreakable pieces: `纽约 12/20 20:00 –` and `12/21 05:00 ·`. */
const rows = computed(() => (props.items ?? []).map((item, index, items) =>
  item.ends.map((end, at) => {
    const start = at === 0 ? `${item.place} ${end}` : end
    if (at < item.ends.length - 1) return `${start} –`
    return index < items.length - 1 ? `${start} ·` : start
  })))
</script>

<style scoped>
.attendance-other-zones {
  margin: 0;
  line-height: 1.5;
}

.attendance-other-zones__item {
  display: inline-block;
  max-width: 100%;
}

.attendance-other-zones__time {
  white-space: nowrap;
}
</style>
