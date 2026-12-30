<template>
  <div class="training-template" data-training-template>
    <p v-if="session.stale.value" role="alert">
      {{ t('会话已变化，请重新打开模板。', 'Your session changed. Reopen this template.') }}
    </p>
    <p v-else-if="unavailable" role="status">
      {{ t('新人培训尚未启用，或当前账号没有学习管理权限。', 'New hire training is unavailable or requires learning administrator access.') }}
    </p>
    <template v-else>
      <div class="training-template__scope">
        <span>{{ t('本组织的培训规则与云课堂管理同步，独立于当前工作表。', 'Training rules are shared with Classroom Admin across this organization and run independently of this sheet.') }}</span>
        <button v-if="ready" type="button" :disabled="busy" @click="router.push({ name: 'elearning-admin' })">
          {{ t('打开云课堂管理', 'Open Classroom Admin') }}
        </button>
      </div>
      <p v-if="busy && !ready" role="status">{{ t('正在加载培训规则…', 'Loading training rules…') }}</p>
      <ElearningOnboardingSection
        embedded
        :is-zh="isZh"
        :disabled="false"
        :published-course="null"
        @available="setAvailable"
        @busy="busy = $event"
      >
        <template #flow="{ input, courses, certificates, editTrigger, configure }">
          <MetaAutomationFlowEditPanel
            fixed-steps
            :trigger="trainingTrigger(input)"
            :steps="trainingActions(input, courses, certificates)"
            :has-rule-conditions="false"
            add-blocked-reason=""
            @edit-trigger="editTrigger"
            @configure="configure"
          >
            <template #hint>
              {{ t('点击触发卡或步骤旁的「配置」修改下方表单。预览后确认启用。', 'Select the trigger or Configure to edit the form below. Preview the audience before enabling.') }}
            </template>
          </MetaAutomationFlowEditPanel>
        </template>
      </ElearningOnboardingSection>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { provideElearningDraft } from '../composables/useElearningDraft'
import { useLocale } from '../composables/useLocale'
import type { OnboardingCourse, OnboardingInput } from '../services/elearningOnboarding'
import ElearningOnboardingSection from './ElearningOnboardingSection.vue'
import type { FlowTriggerCard, FlowEditStep } from '../multitable/automationFlowView'
import MetaAutomationFlowEditPanel from '../multitable/components/MetaAutomationFlowEditPanel.vue'

const router = useRouter()
const session = provideElearningDraft()
const { isZh } = useLocale()
const t = (zh: string, en: string) => isZh.value ? zh : en
const busy = ref(false)
const ready = ref(false)
const unavailable = ref(false)

function setAvailable(value: boolean) {
  ready.value = value
  unavailable.value = !value
}

// The graph is a view of the learning form. Its identifiers never enter the
// sheet automation action library, executor, history or save payload.
function trainingTrigger(input: OnboardingInput): FlowTriggerCard {
  return {
    type: 'hire_date',
    label: t('新人入职', 'New hire start date'),
    detail: [
      input.hireFrom && t(`从 ${input.hireFrom} 起`, `From ${input.hireFrom}`),
      input.department && t(`部门 · ${input.department}`, `Department · ${input.department}`),
      input.position && t(`岗位 · ${input.position}`, `Position · ${input.position}`),
      input.workType && t(`工种 · ${input.workType}`, `Work type · ${input.workType}`),
    ].filter(Boolean).join(' / '),
  }
}

function trainingActions(
  input: OnboardingInput,
  courses: OnboardingCourse[],
  certificates: { key: string, name: string }[],
): FlowEditStep[] {
  const selected = [input.courseVersionId, ...(input.additionalCourseVersionIds ?? [])]
  const names = selected.map(id => courses.find(course => course.courseVersionId === id)?.title).filter(Boolean)
  const steps: FlowEditStep[] = [
    {
      id: 'assign', type: 'assign_courses', category: 'other', label: t('指派课程与考试', 'Assign courses and exams'),
      summary: names.length
        ? [input.planTitle, names.join(' / '), t(`${input.dueDays} 天内完成`, `Due in ${input.dueDays} days`)].filter(Boolean).join(' · ')
        : t('请选择已发布的课程', 'Choose a published course'),
    },
  ]
  const { reminderDays: days, extraAttempts: extra } = input
  if (days === undefined || extra === undefined) return steps
  steps.push(
    {
      id: 'reminder', type: 'remind_incomplete', category: 'message', label: t('催办未完成的培训', 'Remind learners with unfinished training'),
      summary: t(`每 ${days} 天提醒一次，按学习中心的通知设置发送`,
        days === 1 ? 'Daily, using Learning Center notification settings' : `Every ${days} days, using Learning Center notification settings`),
    },
    {
      id: 'retake', type: 'exam_retake', category: 'other', label: t('未通过后补考', 'Retakes after a failed exam'),
      summary: extra === 0 ? t('仅使用试卷规定次数', 'Use the exam attempt limit')
        : t(`原次数用完且已公布未通过成绩后，可补考 ${extra} 次`, `Extra attempts after the last failed result is published · ${extra}`),
    },
  )
  if (certificates.length) {
    const certificate = certificates.find(item => item.key === input.certificateKey)
    steps.push({
      id: 'certificate', type: 'completion_certificate', category: 'other', label: t('结业证书', 'Completion certificate'),
      summary: certificate ? t(`全部完成后颁发「${certificate.name}」`, `Award “${certificate.name}” on completion`)
        : t('不发证', 'Do not issue'),
    })
  }
  return steps
}
</script>

<style scoped>
.training-template { min-width: 0; font-size: 13px; color: var(--ms-text-1); }
.training-template__scope { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 12px 0; }
.training-template__scope span { flex: 1 1 220px; }
.training-template__scope button {
  color: var(--ms-color-primary);
  background: var(--ms-bg-card);
  border: 1px solid var(--ms-border);
  border-radius: var(--ms-radius-sm);
  padding: 6px 10px;
  font: inherit;
  cursor: pointer;
}
</style>
