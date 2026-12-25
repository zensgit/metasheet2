<template>
  <section
    v-if="!draft.stale.value && (overview || error)"
    class="onboarding" data-testid="onboarding" aria-labelledby="onboarding-title" :aria-busy="busy"
  >
    <h2 id="onboarding-title">
      <button type="button" data-testid="onboarding-toggle" :aria-expanded="open" @click="open = !open">
        <span>{{ tr('New hire training', '新人培训') }}</span>
        <span class="summary">
          {{ tr(`${active} active`, `已启用 ${active} 项`) }}
          <span class="chevron" aria-hidden="true">⌄</span>
        </span>
      </button>
    </h2>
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
            {{ overview.notifications.dingTalk ? tr('DingTalk configured', '钉钉推送 已配置') : tr('DingTalk off', '钉钉推送 未启用') }}
          </span>
          <span class="hint">{{ overview.notifications.dingTalk
            ? tr('Delivery depends on each learner’s linked account.', '实际送达取决于个人绑定。')
            : tr('Learners can still find assignments in the Learning Center.', '学员仍可在学习中心查看培训任务。') }}</span>
        </div>
        <form v-if="available.length" @submit.prevent="preview">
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
                v-model="hireFrom" type="date" data-testid="onboarding-from" required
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
          <button type="submit" data-testid="onboarding-preview" :disabled="locked || !valid">
            {{ tr('Preview audience', '预览指派范围') }}
          </button>
          <div v-if="previewed" class="preview" data-testid="onboarding-summary">
            <div role="status">
              <strong>{{ tr(`${previewed.eligibleCount} eligible now`, `当前可指派 ${previewed.eligibleCount} 人`) }}</strong>
              <span>{{ tr(`${previewed.missingHireDateCount} missing a hire date`, `${previewed.missingHireDateCount} 人缺少入职日期`) }}</span>
            </div>
            <p>{{ tr('The roster updates at each run. Prior assignments of the same course version, even revoked ones, are skipped.',
              '每次执行时重新筛选本组织成员。同一课程版本已指派过的学员不会重复收到，已撤销的也会跳过。') }}</p>
            <button type="button" class="primary" data-testid="onboarding-enable" :disabled="locked || !valid" @click="enable">
              {{ tr('Enable automatic assignment', '确认启用自动指派') }}
            </button>
          </div>
        </form>
        <p v-else class="hint">
          {{ tr('To add training, publish a video and exam below and choose “New hire training”.',
            '要新增培训，请在下方发布视频课与考试，参加方式选择「新人培训」。') }}
        </p>
        <p class="hint">{{ tr('The system scans every 5 minutes, assigning up to 50 learners per rule per run. Pausing keeps existing assignments.',
          '系统每 5 分钟扫描一次，每条规则每次最多指派 50 人。暂停后保留已有指派。') }}</p>
      </template>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="busy || notice" role="status" class="notice">{{ busy ? tr('Working…', '处理中…') : notice }}</p>
      <article v-for="rule in overview?.rules" :key="rule.courseVersionId">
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
        <div class="actions">
          <button
            type="button" :disabled="locked" data-testid="onboarding-records"
            :aria-expanded="records?.id === rule.courseVersionId" @click="toggleRecords(rule)">
            {{ records?.id === rule.courseVersionId ? tr('Hide records', '收起记录') : tr('Training records', '培训记录') }}
          </button>
          <button type="button" v-if="rule.enabled" :disabled="locked" data-testid="onboarding-run" @click="run(rule)">
            {{ tr('Assign one batch now', '立即指派一批') }}
          </button>
          <button type="button" :disabled="locked" data-testid="onboarding-state" @click="toggleState(rule)">
            {{ rule.enabled ? tr('Pause', '暂停规则') : tr('Resume', '恢复规则') }}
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
                      {{ row.learnerName }}
                      <span v-if="row.assignmentStatus === 'revoked'">{{ tr('Revoked', '已撤销') }}</span>
                    </th>
                    <td>{{ progressLabels[row.courseProgress] }}</td>
                    <td>{{ row.examStatus ? examLabels[row.examStatus] : '—' }}</td>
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
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { useElearningDraft } from '../composables/useElearningDraft'
import { ElearningApiError } from '../services/elearning'
import {
  createOnboardingRule, getOnboardingOverview, getOnboardingRecords,
  previewOnboarding, runOnboardingRule, setOnboardingRuleState,
  type OnboardingCourse, type OnboardingOverview, type OnboardingPreview, type OnboardingRecord, type OnboardingRule,
} from '../services/elearningOnboarding'

const props = defineProps<{ isZh: boolean, publishedCourse: OnboardingCourse | null, disabled: boolean }>()
const emit = defineEmits<{ available: [value: boolean], busy: [value: boolean], enabled: [versionId: string] }>()
const tr = (en: string, zh: string) => props.isZh ? zh : en
const draft = useElearningDraft()
const open = ref(false)
const busy = ref(false)
const locked = computed(() => busy.value || props.disabled)
const overview = shallowRef<OnboardingOverview>()
const chooser = ref<HTMLSelectElement>()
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
  const courses = (overview.value?.courses ?? []).filter(course => !used.has(course.courseVersionId))
  const fresh = props.publishedCourse
  if (fresh && !used.has(fresh.courseVersionId) && !courses.some(c => c.courseVersionId === fresh.courseVersionId)) courses.unshift(fresh)
  return courses
})
const valid = computed(() => available.value.some(course => course.courseVersionId === courseVersionId.value)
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

watch([courseVersionId, hireFrom, dueDays], () => { previewed.value = undefined }, { flush: 'sync' })
watch(() => props.publishedCourse, async course => {
  if (!course || !draft.isCurrent()) return
  courseVersionId.value = course.courseVersionId
  hireFrom.value = overview.value?.today ?? ''
  open.value = true
  notice.value = error.value = ''
  await nextTick()
  if (draft.isCurrent()) chooser.value?.focus()
})

function problem(code: string) {
  if (code === 'owner_unavailable') return tr('Rule owner unavailable. Pause and resume as an active administrator.',
    '规则负责人已不可用。请由当前管理员暂停后恢复规则，接管后续指派。')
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
      overview.value = records.value = previewed.value = undefined
      emit('available', false)
      return
    }
    open.value = true
    if (code === 'conflict') error.value = tr('This rule changed. Refresh before continuing.', '规则已变化，请刷新后再操作。')
    else if (status === 400) error.value = tr('Check the hire date and deadline.', '请检查入职起始日和完成期限。')
    else error.value = problem(code)
  } finally {
    busy.value = false
    emit('busy', false)
  }
}

async function reload() {
  const data = await getOnboardingOverview(draft.fetch)
  if (!draft.isCurrent()) return
  overview.value = data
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

const input = () => ({ courseVersionId: courseVersionId.value, hireFrom: hireFrom.value, dueDays: dueDays.value })

function preview() {
  if (!valid.value) return
  return perform(async () => {
    previewed.value = undefined
    const query = input()
    const result = await previewOnboarding(query, draft.fetch)
    if (draft.isCurrent() && query.courseVersionId === courseVersionId.value
      && query.hireFrom === hireFrom.value && query.dueDays === dueDays.value) previewed.value = result
  })
}

function enable() {
  if (!previewed.value || !valid.value) return
  return perform(async () => {
    previewed.value = undefined
    await createOnboardingRule(input(), draft.fetch)
    if (!draft.isCurrent()) return
    emit('enabled', courseVersionId.value)
    notice.value = tr('Automatic assignment enabled.', '已启用自动指派。')
    await reload()
  })
}

function toggleState(rule: OnboardingRule) {
  return perform(async () => {
    await setOnboardingRuleState(rule.courseVersionId, !rule.enabled, draft.fetch)
    if (draft.isCurrent()) await reload()
  })
}

function run(rule: OnboardingRule) {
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

onMounted(() => void refresh(true))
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
.scroll { overflow: auto; }
.scroll-hint { display: none; }
table { width: 100%; border-collapse: collapse; font-size: .91rem; text-align: left; white-space: nowrap; }
caption { text-align: left; padding: 4px 0 8px; }
th, td { padding: 9px 8px; border-block: 1px solid var(--line); font-variant-numeric: tabular-nums; }
thead th { background: var(--ms-bg-page); }
th span { display: block; font-weight: 400; color: var(--muted); }
@media (max-width: 640px) {
  .fields { grid-template-columns: minmax(0, 1fr); }
  .scroll-hint { display: block; }
  .body > .row { flex-wrap: nowrap; }
  .body > .row button { flex-shrink: 0; }
  .body { padding: 0 12px 12px; }
  h2 button { padding: 12px; }
}
</style>
