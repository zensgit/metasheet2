<template>
  <div
    v-if="counts"
    class="attendance-default-rule-preflight"
    role="alert"
    data-default-rule-preflight
  >
    <p class="attendance-default-rule-preflight__title" data-default-rule-preflight-title>{{ title }}</p>
    <p class="attendance-default-rule-preflight__body" data-default-rule-preflight-body>{{ body }}</p>
    <p
      v-if="showSeparateConflict"
      class="attendance-default-rule-preflight__body"
      data-default-rule-preflight-extra
    >{{ extraLine }}</p>
    <ul
      v-if="counts.startedContext > 0 || counts.tripContext > 0 || counts.invalidTargetContext > 0"
      class="attendance-default-rule-preflight__details"
    >
      <li v-if="counts.startedContext > 0" data-default-rule-preflight-started>{{ startedLine }}</li>
      <li v-if="counts.tripContext > 0" data-default-rule-preflight-trip>{{ tripLine }}</li>
      <li v-if="counts.invalidTargetContext > 0" data-default-rule-preflight-invalid>{{ invalidLine }}</li>
    </ul>
    <p v-if="counts.evaluatedUsers > 0" data-default-rule-preflight-evaluated>{{ evaluatedLine }}</p>
    <div class="attendance-default-rule-preflight__actions">
      <button type="button" data-default-rule-preflight-recheck @click="emit('recheck')">
        {{ tr('Check again', '重新检查') }}
      </button>
      <button type="button" data-default-rule-preflight-dismiss @click="emit('dismiss')">
        {{ tr('Dismiss', '关闭') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { AttendanceDefaultRulePreflightCounts } from './useAttendanceDefaultRulePreflight'

const props = defineProps<{
  tr: (en: string, zh: string) => string
  counts: AttendanceDefaultRulePreflightCounts | null
}>()

const emit = defineEmits<{
  recheck: []
  dismiss: []
}>()

const title = computed(() => props.tr(
  `Cannot save now: ${props.counts?.conflictingUsers ?? 0} employees affected`,
  `暂不能保存：${props.counts?.conflictingUsers ?? 0} 名员工受影响`,
))

const startedBody = computed(() => props.tr(
  'Their shifts have already started (under the current or the edited rule). Saving would change shifts in progress, so the server refuses it. Punches do not matter. Save again after those shifts end, for example at night or at the weekend when nobody is scheduled.',
  '这些员工的班次已经开始（按当前规则或修改后的规则计算），保存会改变进行中的班次，系统会拒绝保存。打卡与否不影响判断。请在这些班次结束后再保存，例如没有排班的夜间或周末。',
))

const otherBody = computed(() => props.tr(
  'This change conflicts with approved business trips or employee timezone settings, so the server refuses it. Adjust the rule (for example the working hours), resolve those trips or settings first, or save after the related trips have ended.',
  '这项修改会与已批准的出差安排或员工时区配置冲突，系统会拒绝保存。请调整规则（例如上下班时间），或先处理相关的出差安排或时区配置，也可以在相关出差结束后再保存。',
))

const body = computed(() => ((props.counts?.startedContext ?? 0) > 0 ? startedBody.value : otherBody.value))

const showSeparateConflict = computed(() => {
  const counts = props.counts
  if (!counts) return false
  return counts.startedContext > 0 && (counts.tripContext > 0 || counts.invalidTargetContext > 0)
})

const extraLine = computed(() => props.tr(
  'Some employees\' business trips or timezone settings also conflict with this change and need separate attention.',
  '另有员工的出差安排或时区配置与这项修改冲突，需单独处理。',
))

const startedLine = computed(() => props.tr(
  `Shift in progress: ${props.counts?.startedContext ?? 0}`,
  `班次进行中：${props.counts?.startedContext ?? 0} 人`,
))

const tripLine = computed(() => props.tr(
  `Business-trip conflict: ${props.counts?.tripContext ?? 0}`,
  `出差安排冲突：${props.counts?.tripContext ?? 0} 人`,
))

const invalidLine = computed(() => props.tr(
  `Timezone configuration conflict: ${props.counts?.invalidTargetContext ?? 0}`,
  `时区配置冲突：${props.counts?.invalidTargetContext ?? 0} 人`,
))

const evaluatedLine = computed(() => props.tr(
  `${props.counts?.evaluatedUsers ?? 0} employees checked`,
  `共检查 ${props.counts?.evaluatedUsers ?? 0} 名员工`,
))
</script>

<style scoped>
.attendance-default-rule-preflight {
  margin-top: 12px;
  padding: 12px 14px;
  border: 1px solid #e3b341;
  border-radius: 8px;
  background: #fff8e8;
  color: #3d2e00;
}

.attendance-default-rule-preflight__title {
  margin: 0 0 8px;
  font-weight: 650;
}

.attendance-default-rule-preflight__body,
.attendance-default-rule-preflight__details {
  margin: 0 0 8px;
}

.attendance-default-rule-preflight__details {
  padding-left: 18px;
}

.attendance-default-rule-preflight__actions {
  display: flex;
  gap: 8px;
}
</style>
