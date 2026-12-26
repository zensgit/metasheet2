<template>
  <div class="plan-fields">
    <div class="grid two">
      <label>
        {{ tr('Plan name', '计划名称') }}
        <input
          v-model="settings.planTitle" maxlength="80" type="text" data-testid="onboarding-plan-title" :disabled="disabled"
          :required="settings.additionalCourseVersionIds.length > 0" :placeholder="tr('Required for multiple courses', '多课计划必填')">
      </label>
      <label>
        {{ tr('Additional courses', '添加课程') }}
        <select
          data-testid="onboarding-add-course" :disabled="disabled || !primaryId || !remaining.length || settings.additionalCourseVersionIds.length >= 9"
          :value="''" @change="add">
          <option value="" disabled>{{ tr('Up to 10 courses in total', '含主课最多 10 门') }}</option>
          <option v-for="course in remaining" :key="course.courseVersionId" :value="course.courseVersionId">{{ label(course) }}</option>
        </select>
      </label>
    </div>
    <ul v-if="settings.additionalCourseVersionIds.length">
      <li v-for="id in settings.additionalCourseVersionIds" :key="id">
        {{ title(id) }}
        <button
          type="button" :disabled="disabled" :aria-label="tr('Remove ', '移除') + title(id)"
          @click="settings.additionalCourseVersionIds = settings.additionalCourseVersionIds.filter(value => value !== id)">×</button>
      </li>
    </ul>
    <div class="grid">
      <label v-for="filter in filters" :key="filter.field">
        {{ filter.label }}
        <input
          v-model="settings[filter.field]" :list="prefix + filter.field" :maxlength="filter.field === 'workType' ? 80 : 100" type="text"
          :data-testid="'onboarding-' + filter.field" :disabled="disabled" :placeholder="tr('Any', '不限')">
        <datalist :id="prefix + filter.field">
          <option v-for="item in filter.items" :key="item" :value="item" />
        </datalist>
      </label>
    </div>
    <p>{{ tr('All filled filters must match exactly. Department and position come from employee profiles.',
      '填写的条件须同时精确匹配。部门和岗位读取员工资料，留空表示不限。') }}</p>
    <div class="grid">
      <label>
        {{ tr('Reminder interval in days', '催办间隔（天）') }}
        <input
          v-model.number="settings.reminderDays" ref="reminder" data-testid="onboarding-reminder" type="number"
          min="1" max="30" step="1" required :disabled="disabled">
      </label>
      <label>
        {{ tr('Extra retakes', '额外补考次数') }}
        <input
          v-model.number="settings.extraAttempts" ref="attempts" data-testid="onboarding-attempts" type="number"
          min="0" max="3" step="1" required :disabled="disabled">
      </label>
      <label>
        {{ tr('Completion certificate', '结业证书') }}
        <select v-model="settings.certificateKey" ref="certificate" data-testid="onboarding-certificate" :disabled="disabled || !certificates.length">
          <option value="">{{ tr('Do not issue', '不发证') }}</option>
          <option v-for="item in certificates" :key="item.key" :value="item.key">{{ item.name }}</option>
        </select>
      </label>
    </div>
    <p>
      {{ tr('Extra retakes unlock only after all normal attempts are used and a failing result has been released.',
        '原考试次数用完且已公布未通过成绩后，才可使用额外补考机会。') }}
      {{ settings.certificateKey ? tr('Learners receive one certificate after completing all videos and passing all exams.',
        '看完计划内全部视频并通过所有考试后，自动发放一次结业证书。')
        : !certificates.length ? tr('To issue certificates, enable incentives and publish a compatible template.',
          '如需发证，请开启激励功能并发布适用的证书模板。') : '' }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import type { OnboardingCourse, OnboardingOptions, OnboardingSettings } from '../services/elearningOnboarding'

const props = defineProps<{
  options: OnboardingOptions
  certificates: { key: string, name: string }[]
  courses: OnboardingCourse[]
  primaryId: string
  disabled: boolean
  isZh: boolean
  label: (course: OnboardingCourse) => string
}>()
const settings = defineModel<OnboardingSettings>({ required: true })
const prefix = useId()
const tr = (en: string, zh: string) => props.isZh ? zh : en
const reminder = ref<HTMLInputElement>()
const attempts = ref<HTMLInputElement>()
const certificate = ref<HTMLSelectElement>()
const filters = computed(() => [
  { field: 'department', label: tr('Department', '部门'), items: props.options.departments },
  { field: 'position', label: tr('Position', '岗位'), items: props.options.positions },
  { field: 'workType', label: tr('Trade', '工种'), items: props.options.workTypes },
] as const)
const remaining = computed(() => props.courses.filter(course => course.courseVersionId !== props.primaryId
  && !settings.value.additionalCourseVersionIds.includes(course.courseVersionId)))

function title(id: string) {
  const course = props.courses.find(item => item.courseVersionId === id)
  return course ? props.label(course) : tr('Unavailable course', '不可用的课程')
}

function add(event: Event) {
  const select = event.target as HTMLSelectElement
  const id = select.value
  select.value = ''
  if (props.disabled || !props.primaryId || settings.value.additionalCourseVersionIds.length >= 9
    || !remaining.value.some(course => course.courseVersionId === id)) return
  settings.value.additionalCourseVersionIds = [...settings.value.additionalCourseVersionIds, id]
}

defineExpose({ focus: (index: number) => (index === 1 ? reminder : index === 2 ? attempts : certificate).value?.focus() })
</script>

<style scoped>
.plan-fields, .grid, label { display: grid; gap: var(--ms-space-3); grid-template-columns: minmax(0, 1fr); }
.grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }
.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
label { gap: var(--ms-space-1); font-size: .94rem; }
input, select, button {
  font: inherit;
  color: inherit;
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border-light);
  border-radius: var(--ms-radius-sm);
  min-width: 0;
  width: 100%;
  padding: 7px var(--ms-space-2);
}
p { margin: 0; color: var(--ms-text-2); font-size: .91rem; }
ul { display: flex; flex-wrap: wrap; gap: var(--ms-space-2); margin: 0; padding: 0; list-style: none; }
li { display: flex; align-items: center; background: var(--el-color-primary-light-9); overflow-wrap: anywhere; padding-left: var(--ms-space-2); border-radius: var(--ms-radius-sm); }
button { flex-shrink: 0; width: auto; background: transparent; border: 0; font-size: 1.2rem; padding-block: var(--ms-space-1); cursor: pointer; }
@media (max-width: 640px) {
  .grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
