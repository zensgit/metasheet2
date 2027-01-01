<template>
  <section
    v-if="!draft.stale.value && (overview || error)"
    class="onboarding" data-testid="onboarding" aria-labelledby="onboarding-title" :aria-busy="busy"
  >
    <h2 id="onboarding-title">
      <span v-if="embedded" class="embedded-title">{{ tr('New hire training', '新人培训') }}</span>
      <button v-else ref="toggle" type="button" data-testid="onboarding-toggle" :aria-expanded="open" @click="open = !open">
        <span>{{ tr('New hire training', '新人培训') }}</span>
        <span class="summary">
          {{ tr(`${active} active`, `已启用 ${active} 项`) }}
          <span class="chevron" aria-hidden="true">⌄</span>
        </span>
      </button>
    </h2>
    <p v-if="overview?.creditRuleMissing" class="credit-warning" role="alert" data-testid="onboarding-credit-required">
      {{ tr('Incentives are on, but learners cannot submit a passing exam. Publish a “Pass exam” rule under Credit rules in Classroom Admin, then refresh New hire training.',
        '激励已启用，缺少「考试通过」学分规则，学员达到及格分数时将无法交卷。请先在云课堂管理的「学分规则」中发布「考试通过」规则，再刷新新人培训。') }}
    </p>
    <div v-if="open" class="body">
      <div class="row">
        <p>{{ tr('Assign video courses automatically. Learners take the exam after watching.', '自动指派视频课，看完后参加考试。') }}</p>
        <button type="button" :disabled="locked" data-testid="onboarding-refresh" @click="refresh()">
          {{ tr('Refresh', '刷新') }}
        </button>
      </div>
      <template v-if="overview">
        <div v-if="overview.notifications" class="channels" data-testid="onboarding-notifications">
          <span :class="{ configured: overview.notifications.inbox }">
            {{ overview.notifications.inbox ? tr('In-app notifications enabled', '站内通知 已启用') : tr('In-app notifications off', '站内通知 未启用') }}
          </span>
          <span :class="{ configured: overview.notifications.dingTalk }">
            {{ overview.notifications.dingTalk ? tr('DingTalk dispatch enabled on server', '钉钉推送 服务端已启用') : tr('DingTalk off', '钉钉推送 未启用') }}
          </span>
          <span class="hint">{{ overview.notifications.dingTalk
            ? tr('An administrator can select DingTalk alerts in Cloud classroom installation. Delivery also requires a configured organization app and linked accounts.',
              '请管理员在「云课堂安装」中勾选新人培训钉钉通知。实际发送还需配置本组织应用并绑定个人账号。')
            : tr('Learners can still find assignments in the Learning Center.', '学员仍可在学习中心查看培训任务。') }}</span>
          <span class="hint">{{ overview.notifications.inbox
            ? tr('Reminders, retake alerts and owner updates appear in the workbench inbox.',
              '催办、补考和负责人通知可在多维表工作台铃铛查看。')
            : tr('Enable in-app notifications to receive reminders, retake alerts and owner updates.',
              '请启用站内通知，以接收催办、补考和负责人通知。') }}</span>
        </div>
        <details v-if="overview.options" class="trade">
          <summary>{{ tr('Manage an employee’s trade', '维护员工工种') }}</summary>
          <form class="trade-fields" @submit.prevent="saveTrade(false)">
            <ElearningAssigneePicker
              v-model="tradeUser" :key="tradeRevision" :is-zh="isZh" :label="tr('Employee', '员工')" :disabled="locked"
              test-id-prefix="onboarding-employee" paste-test-id="onboarding-employee-id" :show-selected-id="!invalidTradeUser"
              @paste="checkEmployeePaste"
            />
            <label>
              {{ tr('Trade', '工种') }}
              <input
                v-model="tradeValue" :list="tradeList" type="text" maxlength="80" data-testid="onboarding-trade"
                :placeholder="tr('Select or enter a trade', '选择或输入工种')" :disabled="locked">
              <datalist :id="tradeList">
                <option v-for="item in overview.options.workTypes" :key="item" :value="item" />
              </datalist>
            </label>
            <div class="actions">
              <button type="submit" data-testid="onboarding-save-trade" :disabled="!canEditTrade || !tradeValue.trim()">
                {{ tr('Save trade', '保存工种') }}
              </button>
              <button type="button" data-testid="onboarding-clear-trade" :disabled="!canEditTrade" @click="saveTrade(true)">
                {{ clearing ? tr('Confirm removal', '确认清空') : tr('Remove trade', '清空工种') }}
              </button>
            </div>
            <p v-if="invalidTradeUser" role="alert" data-testid="onboarding-invalid-employee">
              {{ tr('Check the employee ID. Select a valid account or paste the exact ID without surrounding spaces or line breaks.',
                '员工 ID 无效。请重新选择有效的账号，或粘贴准确的员工 ID，避免首尾空白或换行。') }}
            </p>
          </form>
        </details>
        <p v-if="publishedUnavailable && !busy && !error" class="notice" role="status" data-testid="onboarding-course-unavailable">
          {{ tr('The course was published, but its exam may not have opened yet or the course is no longer available. Check the exam window and refresh.',
            '课程已发布，但考试可能尚未开放或课程已不可用。请核对考试开放时间后刷新。') }}
        </p>
        <form v-if="available.length" @submit.prevent="preview">
          <slot name="flow" :input="input()" :courses="available" :certificates="overview.certificates ?? []" :edit-trigger="editTrigger" :configure="configure" />
          <div class="fields">
            <label>
              {{ tr('Published video course and exam', '已发布的视频课与考试') }}
              <select v-model="courseVersionId" ref="chooser" data-testid="onboarding-course" :disabled="locked" required>
                <option value="" disabled>{{ tr('Choose a course', '请选择课程') }}</option>
                <option v-for="course in available" :key="course.courseVersionId" :value="course.courseVersionId">
                  {{ courseTitle(course) }}
                </option>
              </select>
            </label>
            <label>
              {{ tr('Hired on or after', '入职起始日（含）') }}
              <input
                v-model="hireFrom" ref="startDate" type="date" data-testid="onboarding-from" required
                :min="earliest" :max="overview.today" :disabled="locked">
            </label>
            <label>
              {{ tr('Days to complete', '指派后限几天完成') }}
              <input
                v-model.number="dueDays" type="number" data-testid="onboarding-days" required
                min="1" max="365" step="1" :disabled="locked">
            </label>
          </div>
          <p class="hint">
            {{ tr('Shanghai time · Look back up to 90 days. Future hires join on their start date. Members without a hire date are skipped.',
              '按上海时间计算，最多回溯 90 天。后续新人从入职当天起纳入，缺少入职日期的成员将跳过。') }}
          </p>
          <p class="hint">
            {{ tr('Only active accounts working in this organization alone qualify. Grant learning access first.',
              '仅纳入已激活且只在本组织在职的账号。请提前授予学习权限。') }}
          </p>
          <ElearningOnboardingPlanFields
            v-if="overview.options" ref="planFields" v-model="settings" :is-zh="isZh"
            :options="overview.options" :certificates="overview.certificates ?? []" :disabled="locked"
            :courses="available" :primary-id="courseVersionId" :label="courseTitle"
          />
          <button type="submit" data-testid="onboarding-preview" :disabled="locked || !valid">
            {{ tr('Preview audience', '预览指派范围') }}
          </button>
          <div v-if="previewed" class="preview" data-testid="onboarding-summary">
            <div role="status">
              <strong>{{ tr(`${previewed.eligibleCount} eligible now`, `当前可指派 ${previewed.eligibleCount} 人`) }}</strong>
              <span v-if="settings.additionalCourseVersionIds.length">{{ tr('Unique learners across all selected courses', '已按所选课程合并去重') }}</span>
              <span>{{ tr(`${previewed.missingHireDateCount} missing a hire date`, `${previewed.missingHireDateCount} 人缺少入职日期`) }}</span>
            </div>
            <p v-if="previewed.missingLearningAccessCount" data-testid="onboarding-missing-access">
              {{ tr(`${previewed.missingLearningAccessCount} others match but lack learning access. Grant access so the next scan can assign them.`,
                `另有 ${previewed.missingLearningAccessCount} 人符合条件但缺少学习权限。请先授权，系统将在后续扫描时补发指派。`) }}
            </p>
            <p v-if="previewed.priorAssignmentCount" data-testid="onboarding-prior-assignments">
              {{ tr(`Of these learners, ${previewed.priorAssignmentCount} already have a history of assignments for some courses. Only new automatic assignments get reminders and extra retakes. Check revoked assignments and remaining attempts before issuing certificates.`,
                `其中 ${previewed.priorAssignmentCount} 人已有部分课程的指派记录。仅本计划新自动指派的课程提供催办和额外补考。若需发证，请先核对旧任务是否已撤销、考试次数是否足够。`) }}
            </p>
            <p>{{ tr('The roster updates at each run. Prior assignments of the same course version, even revoked ones, are skipped.',
              '每次执行时重新筛选本组织成员。同一课程版本已指派过的学员不会重复收到，已撤销的也会跳过。') }}</p>
            <button type="button" class="primary" data-testid="onboarding-enable" :disabled="locked || !valid || overview.creditRuleMissing" @click="enable">
              {{ tr('Enable automatic assignment', '确认启用自动指派') }}
            </button>
          </div>
        </form>
        <p v-else-if="!publishedCourse" class="hint">
          {{ embedded ? tr('Publish a video course and exam in classroom administration, then refresh.',
            '请先在课堂管理发布视频课与考试，再刷新此处。')
            : tr('To add training, publish a video and exam below and choose “New hire training”.',
              '要新增培训，请在下方发布视频课与考试，参加方式选择「新人培训」。') }}
        </p>
        <p class="hint">{{ tr('The system scans every 5 minutes, assigning up to 50 learners per rule per run. Pausing keeps existing assignments.',
          '系统每 5 分钟扫描一次，每条规则每次最多指派 50 人。暂停后保留已有指派。') }}</p>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="busy || notice" role="status" class="notice">{{ busy ? tr('Working…', '处理中…') : notice }}</p>
      <section v-for="plan in plans" :key="plan.key" class="plan" data-testid="onboarding-plan">
        <template v-if="overview?.options">
          <div class="row">
            <h3>{{ plan.head.planTitle || tr('Single course', '单课培训') }} · {{ tr(`${plan.rules.length} course(s)`, `${plan.rules.length} 门课`) }}</h3>
            <button
              type="button" :disabled="locked" data-testid="onboarding-summary-toggle"
              :aria-expanded="metrics?.key === plan.key" @click="toggleSummary(plan.key, plan.head.courseVersionId)">
              {{ metrics?.key === plan.key ? tr('Hide dashboard', '收起看板') : tr('Progress dashboard', '进度看板') }}
            </button>
          </div>
          <div class="details">
            <span>{{ audience(plan.head) }}</span>
            <span v-if="plan.head.reminderDays">{{ tr(`Remind every ${plan.head.reminderDays} days`, `每 ${plan.head.reminderDays} 天催办`) }}</span>
            <span v-if="plan.head.extraAttempts != null">{{ tr(`${plan.head.extraAttempts} extra retakes`, `额外补考 ${plan.head.extraAttempts} 次`) }}</span>
            <span v-if="plan.head.certificateKey">{{ tr('Certificate', '结业证书') }} · {{ certificateName(plan.head.certificateKey) }}</span>
          </div>
          <p v-if="plan.head.certificateKey && plan.rules.some(rule => !rule.enabled)" class="hint">
            {{ tr('Certificates resume when every course rule in this plan is active.', '恢复计划内所有课程规则后，系统将继续发放证书。') }}
          </p>
          <ElearningOnboardingMetrics v-if="metrics?.key === plan.key" :summary="metrics.summary" :is-zh="isZh" />
        </template>
        <article v-for="rule in plan.rules" :key="rule.courseVersionId">
          <div class="row">
            <h3>{{ courseTitle(rule) }}</h3>
            <span class="pill" :class="{ active: rule.enabled }">
              {{ rule.enabled ? tr('Active', '已启用') : tr('Paused', '已暂停') }}
            </span>
          </div>
          <div class="details">
            <span>{{ tr(`Hired since ${rule.hireFrom}`, `${rule.hireFrom} 起入职`) }}</span>
            <span>{{ tr(`Due in ${rule.dueDays} days`, `指派后 ${rule.dueDays} 天内`) }}</span>
            <span>{{ tr(`${rule.assignedCount} assigned`, `累计指派 ${rule.assignedCount} 人`) }}</span>
            <span>{{ rule.lastRunAt ? tr('Last run ', '上次执行 ') + time(rule.lastRunAt) : tr('Awaiting first run', '待首次执行') }}</span>
          </div>
          <p v-if="rule.lastError" role="alert">{{ problem(rule.lastError) }}</p>
          <p v-if="rule.completionOnly" class="hint">
            {{ tr('The exam has ended. No new assignments or extra retakes. Completion notifications and certificates can still be processed.',
              '考试已结束，不再指派或开放额外补考。仍可处理完成通知和结业证书。') }}
            <template v-if="!rule.enabled">
              {{ tr('Resuming makes you responsible for the existing learners.', '恢复后，你将接管已指派学员的结业处理。') }}
            </template>
          </p>
          <p v-else-if="!rule.enabled" class="hint">
            {{ tr('Resuming makes you the rule owner for future assignments and notifications.',
              '恢复后，你将成为此规则的负责人，接管后续指派及负责人通知。') }}
          </p>
          <div class="actions">
            <button
              type="button" :disabled="locked" data-testid="onboarding-records"
              :aria-expanded="records?.id === rule.courseVersionId" @click="toggleRecords(rule)">
              {{ records?.id === rule.courseVersionId ? tr('Hide records', '收起记录') : tr('Training records', '培训记录') }}
            </button>
            <button type="button" v-if="rule.enabled && !rule.completionOnly" :disabled="locked || overview?.creditRuleMissing" data-testid="onboarding-run" @click="run(rule)">
              {{ tr('Assign one batch now', '立即指派一批') }}
            </button>
            <button type="button" :disabled="locked || resumeBlocked(rule)" data-testid="onboarding-state" @click="toggleState(rule)">
              {{ rule.enabled ? tr('Pause', '暂停规则') : rule.completionOnly
                ? tr('Resume completion processing', '恢复结业处理') : tr('Resume', '恢复规则') }}
            </button>
          </div>
          <template v-if="records && records.id === rule.courseVersionId">
            <p v-if="!records.rows.length">{{ tr('No assignments yet.', '暂无指派记录。') }}</p>
            <template v-else>
              <p class="hint scroll-hint">{{ tr('Swipe for dates and deadlines.', '左右滑动查看指派、截止和完成时间。') }}</p>
              <div class="scroll" tabindex="0">
                <table>
                  <caption>{{ tr('Training records · Shanghai time', '培训记录 · 上海时间') }}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{{ tr('Learner', '学员') }}</th>
                      <th scope="col">{{ tr('Progress', '课程进度') }}</th>
                      <th scope="col">{{ tr('Exam', '考试') }}</th>
                      <th scope="col">{{ tr('Score', '成绩') }}</th>
                      <th scope="col">{{ tr('Assigned', '指派时间') }}</th>
                      <th scope="col">{{ tr('Due', '截止时间') }}</th>
                      <th scope="col">{{ tr('Completed', '完成时间') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(row, index) in records.rows" :key="index">
                      <th scope="row">
                        <bdi>{{ row.learnerName }}</bdi>
                        <span v-if="row.userId && row.userId !== row.learnerName" class="learner-id">
                          {{ tr('User ID', '用户 ID') }} <bdi>{{ row.userId }}</bdi>
                        </span>
                        <span v-if="row.assignmentStatus === 'revoked'">{{ tr('Revoked', '已撤销') }}</span>
                      </th>
                      <td>{{ progressLabels[row.courseProgress] }}</td>
                      <td>
                        {{ row.examStatus ? examLabels[row.examStatus] : '—' }}
                        <span v-if="row.timedOutAttempts" class="hint" data-testid="onboarding-timeouts">
                          · {{ tr(`Timed out: ${row.timedOutAttempts}`, `超时 ${row.timedOutAttempts} 次`) }}
                        </span>
                      </td>
                      <td>{{ score(row) }}</td>
                      <td>{{ time(row.assignedAt) }}</td>
                      <td>{{ time(row.deadline) }}</td>
                      <td>{{ row.completedAt ? time(row.completedAt) : '—' }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <button v-if="records.hasMore" type="button" :disabled="locked" data-testid="onboarding-more" @click="loadRecords(rule, records.rows)">
                {{ tr('Load more records', '加载更多记录') }}
              </button>
            </template>
          </template>
        </article>
      </section>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, inject, nextTick, onMounted, ref, shallowRef, useId, watch } from 'vue'
import { routerKey } from 'vue-router'
import { useElearningDraft } from '../composables/useElearningDraft'
import ElearningAssigneePicker from './ElearningAssigneePicker.vue'
import ElearningOnboardingPlanFields from './ElearningOnboardingPlanFields.vue'
import ElearningOnboardingMetrics from './ElearningOnboardingMetrics.vue'
import { ElearningApiError } from '../services/elearning'
import {
  createOnboardingRule, getOnboardingOverview, getOnboardingRecords, getOnboardingSummary, setOnboardingWorkType,
  type OnboardingInput, type OnboardingSettings, type OnboardingSummary,
  previewOnboarding, runOnboardingRule, setOnboardingRuleState,
  type OnboardingCourse, type OnboardingOverview, type OnboardingPreview, type OnboardingRecord, type OnboardingRule,
} from '../services/elearningOnboarding'

const props = defineProps<{ isZh: boolean, publishedCourse: OnboardingCourse | null, disabled: boolean, embedded?: boolean }>()
const emit = defineEmits<{ available: [value: boolean], busy: [value: boolean], enabled: [versionId: string] }>()
const tr = (en: string, zh: string) => props.isZh ? zh : en
const draft = useElearningDraft()
const router = props.embedded ? null : inject(routerKey, null)
const toggle = ref<HTMLButtonElement>()
const open = ref(!!props.embedded)
const busy = ref(false)
const locked = computed(() => busy.value || props.disabled)
const overview = shallowRef<OnboardingOverview>()
const chooser = ref<HTMLSelectElement>()
const startDate = ref<HTMLInputElement>()
const planFields = ref<InstanceType<typeof ElearningOnboardingPlanFields>>()
const editTrigger = () => startDate.value?.focus()
function configure(stepIndex = 0) {
  if (stepIndex && planFields.value) planFields.value.focus(stepIndex)
  else chooser.value?.focus()
}
const tradeList = useId()
const tradeUser = ref('')
const invalidTradeUser = computed(() => tradeUser.value !== tradeUser.value.trim()
  || tradeUser.value.length > 512 || tradeUser.value.includes('\0') || /[\r\n]/.test(tradeUser.value))
const canEditTrade = computed(() => !locked.value && !!tradeUser.value && !invalidTradeUser.value)
const tradeValue = ref('')
const tradeRevision = ref(0)
const clearing = ref(false)
const defaults = (): OnboardingSettings => ({
  planTitle: '', department: '', position: '', workType: '', certificateKey: '',
  additionalCourseVersionIds: [], reminderDays: 1, extraAttempts: 1,
})
const settings = ref(defaults())
const metrics = shallowRef<{ key: string, summary: OnboardingSummary }>()
const plans = computed(() => {
  const groups = new Map<string, { key: string, head: OnboardingRule, rules: OnboardingRule[] }>()
  for (const rule of overview.value?.rules ?? []) {
    const key = rule.planKey ?? rule.courseVersionId
    const group = groups.get(key)
    if (group) group.rules.push(rule)
    else groups.set(key, { key, head: rule, rules: [rule] })
  }
  return [...groups.values()]
})
function audience(rule: OnboardingRule): string {
  const selected = [
    rule.department && tr('Department ', '部门 ') + rule.department,
    rule.position && tr('Position ', '岗位 ') + rule.position,
    rule.workType && tr('Trade ', '工种 ') + rule.workType,
  ].filter(Boolean)
  return selected.join(' · ') || tr('All eligible new hires', '所有符合条件的新人')
}
function certificateName(key: string): string {
  return overview.value?.certificates?.find(item => item.key === key)?.name ?? key
}
const courseVersionId = ref('')
const hireFrom = ref('')
const dueDays = ref(7)
const previewed = ref<OnboardingPreview>()
const error = ref('')
const notice = ref('')
const records = shallowRef<{ id: string, rows: OnboardingRecord[], hasMore: boolean }>()
const active = computed(() => overview.value?.rules.filter(rule => rule.enabled).length ?? 0)
const earliest = computed(() => overview.value
  ? new Date(Date.parse(overview.value.today) - 90 * 86_400_000).toISOString().slice(0, 10) : '')
const available = computed(() => {
  const used = new Set(overview.value?.rules.map(rule => rule.courseVersionId))
  return (overview.value?.courses ?? []).filter(course => !used.has(course.courseVersionId))
})
const publishedUnavailable = computed(() => {
  const id = props.publishedCourse?.courseVersionId
  return !!id && !overview.value?.rules.some(rule => rule.courseVersionId === id)
    && !available.value.some(course => course.courseVersionId === id)
})
const validPlan = computed(() => {
  const { planTitle, additionalCourseVersionIds: ids, reminderDays, extraAttempts, certificateKey } = settings.value
  return (!ids.length || !!planTitle.trim()) && ids.length <= 9
    && ids.every(id => available.value.some(course => course.courseVersionId === id))
    && Number.isInteger(reminderDays) && reminderDays >= 1 && reminderDays <= 30
    && Number.isInteger(extraAttempts) && extraAttempts >= 0 && extraAttempts <= 3
    && (!certificateKey || overview.value?.certificates?.some(item => item.key === certificateKey))
})
const valid = computed(() => validPlan.value && available.value.some(course => course.courseVersionId === courseVersionId.value)
  && !!overview.value && hireFrom.value >= earliest.value && hireFrom.value <= overview.value.today
  && Number.isInteger(dueDays.value) && dueDays.value >= 1 && dueDays.value <= 365)

function courseTitle(course: OnboardingCourse): string {
  const others = [...available.value, ...(overview.value?.rules ?? [])]
  return others.some(item => item.title === course.title && item.courseVersionId !== course.courseVersionId)
    ? `${course.title} · ${course.courseVersionId.slice(0, 8)}` : course.title
}

const progressLabels = computed(() => ({
  not_started: tr('Not started', '未开始'), in_progress: tr('In progress', '学习中'), completed: tr('Completed', '已完成'),
}))
const examLabels = computed(() => ({
  not_started: tr('Not started', '未开考'), started: tr('In progress', '考试中'), pending_grading: tr('Pending grading', '待阅卷'),
  unpublished: tr('Unpublished', '未公布'), expired: tr('Expired', '已过期'), passed: tr('Passed', '通过'), failed: tr('Failed', '未通过'),
}))
function score(row: OnboardingRecord): string {
  if (row.score === null || (row.examStatus !== 'passed' && row.examStatus !== 'failed')) return '—'
  return row.maxScore === null ? String(row.score) : `${row.score} / ${row.maxScore}`
}
const clock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
})
const time = (value: string) => clock.format(new Date(value))

watch([tradeUser, tradeValue], () => { clearing.value = false }, { flush: 'sync' })
watch(courseVersionId, id => {
  const previous = settings.value.additionalCourseVersionIds
  if (previous.includes(id)) settings.value.additionalCourseVersionIds = previous.filter(value => value !== id)
}, { flush: 'sync' })
watch([courseVersionId, hireFrom, dueDays, settings], () => { previewed.value = undefined }, { flush: 'sync', deep: true })
watch(() => props.publishedCourse, async course => {
  if (!course || !draft.isCurrent()) return
  settings.value = defaults()
  courseVersionId.value = ''
  open.value = true
  await perform(async () => {
    await reload()
    if (!draft.isCurrent()) return
    hireFrom.value = overview.value?.today ?? ''
    if (available.value.some(item => item.courseVersionId === course.courseVersionId)) {
      courseVersionId.value = course.courseVersionId
    }
  })
  await nextTick()
  if (draft.isCurrent()) (chooser.value ?? toggle.value)?.focus()
})

function problem(code: string) {
  if (code === 'credit_rule_required') return tr('The last run lacked the “Pass exam” credit rule.', '上次执行时缺少「考试通过」学分规则。')
  if (code === 'owner_unavailable') return tr('Rule owner unavailable. Pause and resume as an active administrator.',
    '规则负责人已不可用。请由当前管理员暂停再恢复规则，接管后续处理。')
  if (code === 'course_unavailable') return tr('Check that the course and exam are still available.', '请检查课程和考试是否仍然可用。')
  return tr('Training is temporarily unavailable. Refresh to check the latest state.', '新人培训暂不可用，请刷新查看最新状态。')
}

async function perform(task: () => Promise<void>, initial = false) {
  if (busy.value || (!initial && props.disabled) || !draft.isCurrent()) return
  busy.value = true
  emit('busy', true)
  error.value = notice.value = ''
  try {
    await task()
  } catch (cause) {
    if (!draft.isCurrent()) return
    const status = cause instanceof ElearningApiError ? cause.status : 0
    const code = cause instanceof ElearningApiError ? cause.code : 'unavailable'
    if (status === 403 || (status === 404 && !overview.value)) {
      overview.value = metrics.value = records.value = previewed.value = undefined
      emit('available', false)
      return
    }
    open.value = true
    if (status === 409 && code === 'credit_rule_required' && overview.value) {
      overview.value = { ...overview.value, creditRuleMissing: true }
      previewed.value = undefined
      return
    }
    if (code === 'conflict') error.value = tr('This rule changed. Refresh before continuing.', '规则已变化，请刷新后再操作。')
    else if (status === 400) error.value = tr('Check your entries and refresh the available options.', '请检查填写内容，刷新后核对可用选项。')
    else error.value = problem(code)
  } finally {
    busy.value = false
    emit('busy', false)
  }
}

async function reload() {
  let data: OnboardingOverview
  try {
    data = await getOnboardingOverview(draft.fetch)
  } catch (cause) {
    // A missing overview means the feature is off, even if this session saw it
    // earlier. A 404 for an individual employee or rule must not disable it.
    if (cause instanceof ElearningApiError && cause.status === 404) overview.value = undefined
    throw cause
  }
  if (!draft.isCurrent()) return
  overview.value = data
  metrics.value = previewed.value = undefined
  if (!data.options) settings.value = defaults()
  if (settings.value.certificateKey && !data.certificates?.some(item => item.key === settings.value.certificateKey)) {
    settings.value.certificateKey = ''
    notice.value = tr('Selected certificate unavailable. Check the certificate setting before previewing again.',
      '原证书模板已不可用，请核对结业证书后重新预览。')
  }
  if (!hireFrom.value || hireFrom.value < earliest.value) hireFrom.value = data.today
  if (!available.value.some(course => course.courseVersionId === courseVersionId.value)) courseVersionId.value = ''
  emit('available', true)
}

function refresh(initial = false) {
  return perform(async () => {
    previewed.value = records.value = undefined
    await reload()
  }, initial)
}

function input(): OnboardingInput {
  const base = { courseVersionId: courseVersionId.value, hireFrom: hireFrom.value, dueDays: dueDays.value }
  if (!overview.value?.options) return base
  const { planTitle, department, position, workType, reminderDays, extraAttempts, certificateKey,
    additionalCourseVersionIds } = settings.value
  return {
    ...base, reminderDays, extraAttempts,
    ...(planTitle.trim() && { planTitle: planTitle.trim() }),
    ...(department.trim() && { department: department.trim() }),
    ...(position.trim() && { position: position.trim() }),
    ...(workType.trim() && { workType: workType.trim() }),
    ...(certificateKey && { certificateKey }),
    ...(additionalCourseVersionIds.length && { additionalCourseVersionIds: [...additionalCourseVersionIds] }),
  }
}

function checkEmployeePaste(event: ClipboardEvent) {
  // A single-line input silently removes line breaks before emitting its value.
  if (!(event.target instanceof HTMLInputElement) || event.target.type !== 'text' || locked.value) return
  const pasted = event.clipboardData?.getData('text/plain')
  if (pasted && /[\r\n]/.test(pasted)) {
    event.preventDefault()
    tradeUser.value = pasted
  }
}

function saveTrade(clear: boolean) {
  if (!canEditTrade.value || (!clear && !tradeValue.value.trim())) return
  if (clear && !clearing.value) {
    clearing.value = true
    return
  }
  return perform(async () => {
    previewed.value = undefined
    await setOnboardingWorkType(tradeUser.value, clear ? '' : tradeValue.value.trim(), draft.fetch)
    if (!draft.isCurrent()) return
    tradeUser.value = tradeValue.value = ''
    tradeRevision.value++
    notice.value = clear ? tr('Trade removed.', '已清空工种。') : tr('Trade updated.', '工种已保存。')
    await reload()
  })
}

function toggleSummary(key: string, id: string) {
  if (metrics.value?.key === key) {
    metrics.value = undefined
    return
  }
  return perform(async () => {
    metrics.value = undefined
    const summary = await getOnboardingSummary(id, draft.fetch)
    if (draft.isCurrent()) metrics.value = { key, summary }
  })
}

function preview() {
  if (!valid.value) return
  return perform(async () => {
    previewed.value = undefined
    const query = input()
    const result = await previewOnboarding(query, draft.fetch)
    if (draft.isCurrent() && JSON.stringify(query) === JSON.stringify(input())) previewed.value = result
  })
}

function enable() {
  if (!previewed.value || !valid.value || overview.value?.creditRuleMissing) return
  return perform(async () => {
    previewed.value = undefined
    const query = input()
    await createOnboardingRule(query, draft.fetch)
    if (!draft.isCurrent()) return
    for (const id of [query.courseVersionId, ...(query.additionalCourseVersionIds ?? [])]) emit('enabled', id)
    settings.value = defaults()
    notice.value = tr('Automatic assignment enabled.', '已启用自动指派。')
    await reload()
  })
}

function resumeBlocked(rule: OnboardingRule) {
  return !rule.enabled && !rule.completionOnly && overview.value?.creditRuleMissing
}

function toggleState(rule: OnboardingRule) {
  if (resumeBlocked(rule)) return
  return perform(async () => {
    await setOnboardingRuleState(rule.courseVersionId, !rule.enabled, draft.fetch)
    if (draft.isCurrent()) await reload()
  })
}

function run(rule: OnboardingRule) {
  if (rule.completionOnly || overview.value?.creditRuleMissing) return
  return perform(async () => {
    const count = await runOnboardingRule(rule.courseVersionId, draft.fetch)
    if (!draft.isCurrent()) return
    records.value = undefined
    notice.value = tr(`Assigned ${count} learners.`, `本次已指派 ${count} 人。`)
    await reload()
  })
}

function toggleRecords(rule: OnboardingRule) {
  if (records.value?.id === rule.courseVersionId) records.value = undefined
  else void loadRecords(rule)
}

function loadRecords(rule: OnboardingRule, previous: OnboardingRecord[] = []) {
  return perform(async () => {
    if (!previous.length) records.value = undefined
    const data = await getOnboardingRecords(rule.courseVersionId, previous.length, draft.fetch)
    if (draft.isCurrent()) records.value = { ...data, id: rule.courseVersionId, rows: [...previous, ...data.rows] }
  })
}

onMounted(async () => {
  await refresh(true)
  // Owner notifications link to this panel. Do not fetch roster details on navigation.
  if (!draft.isCurrent() || router?.currentRoute.value.hash !== '#onboarding-title') return
  open.value = true
  await nextTick()
  toggle.value?.focus()
})
</script>

<style scoped>
.onboarding {
  --line: var(--ms-border-light);
  --muted: var(--ms-text-2);
  --accent: var(--ms-color-primary);
  min-width: 0;
  border: 1px solid var(--line);
  border-radius: var(--ms-radius-lg);
  background: var(--ms-bg-card);
  font-size: 1rem;
  line-height: 1.55;
}
h2, h3, p { margin: 0; }
button, select, input {
  font: inherit;
  color: inherit;
  border: 1px solid var(--line);
  border-radius: var(--ms-radius-sm);
  padding: 7px 12px;
  background: var(--ms-bg-card);
}
button { font-weight: 550; cursor: pointer; }
button:hover:not(:disabled) { border-color: var(--accent); color: var(--accent); }
button:disabled { cursor: not-allowed; opacity: .56; }
button.primary { background: var(--accent); border-color: var(--accent); color: var(--ms-bg-card); }
button.primary:hover:not(:disabled) { filter: brightness(.9); color: var(--ms-bg-card); }
h2 button, .row, .summary, .details, .actions, .preview div {
  display: flex;
  align-items: center;
  gap: 8px;
}
h2 button, .row { justify-content: space-between; }
h2 button {
  width: 100%;
  padding: 14px 18px;
  font-size: var(--ms-font-size-section-title);
  background: transparent;
  border: 0;
  font-weight: var(--ms-font-weight-title);
}
.summary, .hint, .details, caption { font-size: .91rem; color: var(--muted); }
.chevron { transform: translateY(-3px); font-size: 1.2rem; }
[aria-expanded="true"] .chevron { transform: rotate(180deg) translateY(-3px); }
.body, article, form, .preview, label { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.body { padding: 0 18px 16px; gap: 14px; }
.credit-warning { padding: 0 18px 12px; }
.row, .actions, .details, .preview div { flex-wrap: wrap; }
.fields { display: grid; grid-template-columns: minmax(0, 1.65fr) repeat(2, minmax(0, 1fr)); gap: 12px; }
form, article { padding-top: 14px; border-top: 1px solid var(--line); }
label { font-size: .94rem; gap: 4px; }
input, select { min-width: 0; width: 100%; box-sizing: border-box; padding-inline: 8px; }
.body button { justify-self: start; }
form > button, .actions button:first-child { color: var(--accent); }
.preview, .notice { padding: 14px; border-radius: var(--ms-radius-md); background: var(--el-color-primary-light-9); }
.preview strong { color: var(--accent); font-size: 1rem; }
.preview span { color: var(--muted); }
h3 { font-size: 1rem; overflow-wrap: anywhere; }
.details { column-gap: 16px; }
.pill { font-size: .8rem; padding: 2px 10px; border-radius: 20px; background: var(--ms-bg-page); color: var(--muted); }
.active { color: var(--el-color-success-dark-2); background: var(--el-color-success-light-9); }
[role="alert"] { color: var(--el-color-danger-dark-2); }
.channels { display: flex; align-items: center; flex-wrap: wrap; gap: var(--ms-space-2) var(--ms-space-4); }
.channels > span:not(.hint) { display: inline-flex; align-items: center; gap: var(--ms-space-2); font-weight: 550; font-size: .94rem; }
.channels > span:not(.hint)::before {
  content: "";
  width: var(--ms-space-2);
  height: var(--ms-space-2);
  background: var(--ms-text-3);
  border-radius: 50%;
}
.channels > span.configured::before { background: var(--ms-color-success); }
.embedded-title { display: block; padding: var(--ms-space-4); font-size: var(--ms-font-size-section-title); }
.trade { font-size: .94rem; }
.trade summary { cursor: pointer; color: var(--accent); }
.trade-fields { margin-top: var(--ms-space-2); align-items: start; }
.trade-fields [role="alert"] { grid-column: 1 / -1; }
.plan { display: grid; gap: var(--ms-space-3); grid-template-columns: minmax(0, 1fr); }
.plan > .row { border-top: 1px solid var(--line); padding-top: var(--ms-space-4); }
.plan > .row h3 { font-size: var(--ms-font-size-section-title); }
.plan > .row button { color: var(--accent); }
@media (min-width: 740px) {
  .trade-fields { grid-template-columns: repeat(2, minmax(0, 1fr)) auto; }
  .trade-fields .actions { margin-top: var(--ms-space-5); }
}
.scroll { overflow: auto; }
.scroll-hint { display: none; }
table { width: 100%; border-collapse: collapse; font-size: .91rem; text-align: left; white-space: nowrap; }
caption { text-align: left; padding: 4px 0 8px; }
th, td { padding: 9px 8px; border-block: 1px solid var(--line); font-variant-numeric: tabular-nums; }
thead th { background: var(--ms-bg-page); }
th span { display: block; font-weight: 400; color: var(--muted); }
.learner-id { max-width: 22ch; white-space: normal; overflow-wrap: anywhere; font-size: .85em; }
@media (max-width: 640px) {
  .fields { grid-template-columns: minmax(0, 1fr); }
  .scroll-hint { display: block; }
  .body > .row { flex-wrap: nowrap; }
  .body > .row button { flex-shrink: 0; }
  .body { padding: 0 12px 12px; }
  h2 button { padding: 12px; }
}
</style>
