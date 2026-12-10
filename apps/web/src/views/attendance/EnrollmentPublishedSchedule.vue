<template>
  <div class="attendance__admin-section-header" data-enrollment-published-schedule>
    <div>
      <h4>{{ tr('Personal schedule', '个人排班') }}</h4>
      <p>{{ tr('Employee', '员工') }}：{{ target.userId }} · {{ target.date }}</p>
      <p v-if="state === 'loading'" role="status">{{ tr('Checking the published schedule…', '正在核对已发布排班…') }}</p>
      <p v-else-if="state === 'error'" role="alert">{{ tr('Unable to read this schedule. Check your access or retry.', '未能读取排班，请确认查看权限或重试。') }}</p>
      <p v-else-if="!row">{{ tr('No matching published assignment is visible.', '当前可见范围内没有这条已发布排班。') }}</p>
      <p v-else>{{ row.shift.name }} · {{ tr('Published', '已发布') }} · {{ row.assignment.isActive ? tr('Active', '启用') : tr('Inactive', '停用') }} · {{ row.assignment.startDate }} 至 {{ row.assignment.endDate || tr('No end date', '长期') }}</p>
      <button v-if="state === 'error'" type="button" class="attendance__btn" @click="revision++">{{ tr('Retry', '重试') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { loadEnrollmentSchedule, type EnrollmentScheduleTarget } from './enrollmentSchedule'
const props = defineProps<{
  target: Extract<EnrollmentScheduleTarget, { mode: 'view' }>
  orgId?: string
  fetchSchedule: Parameters<typeof loadEnrollmentSchedule>[0]
  tr: (en: string, zh: string) => string
}>()
const revision = ref(0)
const state = ref<'loading' | 'ready' | 'error'>('loading')
const row = ref<Awaited<ReturnType<typeof loadEnrollmentSchedule>>>(null)
watch(() => [props.target, props.orgId, revision.value], async (_, __, onCleanup) => {
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  row.value = null
  state.value = 'loading'
  try {
    const result = await loadEnrollmentSchedule(props.fetchSchedule, props.target, props.orgId, controller.signal)
    if (controller.signal.aborted) return
    row.value = result
    state.value = 'ready'
  } catch {
    if (!controller.signal.aborted) state.value = 'error'
  }
}, { immediate: true })
</script>
