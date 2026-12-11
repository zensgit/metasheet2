<template>
  <section
    class="results-export"
    aria-labelledby="elearning-results-export-title"
    :aria-busy="busy"
    data-testid="elearning-results-export"
  >
    <h2 id="elearning-results-export-title">{{ tr('Export results to Multitable', '导出学习结果到多维表') }}</h2>
    <label v-if="cohorts.length">
      {{ tr('Assignment batch', '指派批次') }}
      <select v-model="selectedId" :disabled="busy" @change="error = ''">
        <option value="">{{ tr('Choose an assignment batch', '请选择指派批次') }}</option>
        <option v-for="item in cohorts" :key="item.assignmentId" :value="item.assignmentId">
          {{ item.courseVersionTitle }} · {{ formatLearningResultsAssignmentTime(item.assignedAt, isZh) }} · {{ memberCountText(item.memberCount) }}
        </option>
      </select>
    </label>
    <p v-else-if="!busy && !error">{{ tr('No eligible assignment batches.', '没有可导出的指派批次。') }}</p>
    <div v-if="nextCursor || error" class="results-export__actions">
      <button v-if="nextCursor" type="button" :disabled="busy" @click="loadCohorts(nextCursor)">
        {{ tr('Load more batches', '加载更多批次') }}
      </button>
      <button v-if="error" type="button" :disabled="busy" @click="loadCohorts(null)">
        {{ tr('Reload batches', '重新加载批次') }}
      </button>
    </div>

    <form v-if="selected" class="results-export__confirmation" @submit.prevent="submit">
      <dl>
        <div><dt>{{ tr('Course version', '课程版本') }}</dt><dd>{{ selected.courseVersionTitle }}</dd></div>
        <div><dt>{{ tr('Assigned', '指派时间') }}</dt><dd>{{ formatLearningResultsAssignmentTime(selected.assignedAt, isZh) }}</dd></div>
        <div><dt>{{ tr('Full assignment roster', '完整指派名单') }}</dt><dd>{{ memberCountText(selected.memberCount) }}</dd></div>
      </dl>
      <p>
        {{ tr(
          'Export the course-version results for this assignment roster, including learners who have not started or whose assignment was revoked. Repeat assignments of the same version share learning results.',
          '导出本次指派名单的课程版本结果，包括尚未开始学习或指派已撤销的人员。相同课程版本的重复指派共享学习结果。',
        ) }}
      </p>
      <button type="submit" :disabled="busy || error === 'roster-changed'">
        {{ tr('Create or refresh analysis table', '创建或刷新分析表') }}
      </button>
    </form>
    <p v-if="busy" role="status">{{ tr('Working…', '正在处理…') }}</p>
    <p v-if="error" role="alert">{{ errorText }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useElearningDraft } from '../composables/useElearningDraft'
import { setBusinessTimezone } from '../multitable/utils/business-timezone'
import { AppRouteNames } from '../router/types'
import { ElearningApiError } from '../services/elearning'
import { exportElearningResults, listElearningResultsCohorts, type ElearningResultsCohort } from '../services/elearningResultsExport'
import { formatLearningResultsAssignmentTime } from '../multitable/utils/learning-results-time'

const props = defineProps<{ isZh: boolean }>()
const router = useRouter()
const draft = useElearningDraft()
const cohorts = ref<ElearningResultsCohort[]>([])
const selectedId = ref('')
const nextCursor = ref<string | null>(null)
const fetchedCursors = new Set<string>()
const busy = ref(false)
const error = ref<'' | 'roster-changed' | 'forbidden' | 'unavailable'>('')
const selected = computed(() => cohorts.value.find(item => item.assignmentId === selectedId.value))

function tr(en: string, zh: string): string {
  return props.isZh ? zh : en
}

function memberCountText(count: number): string {
  return tr(`${count} learners`, `${count} 名学员`)
}

const errorText = computed(() => {
  if (error.value === 'roster-changed') return tr('The roster changed. Reload the batches before exporting.', '指派名单已变化，请重新加载批次后导出。')
  if (error.value === 'forbidden') return tr('You do not have access to export this roster.', '你没有导出此名单的权限。')
  return tr('Learning results are temporarily unavailable.', '学习结果暂不可用。')
})

function clearSelection(): void {
  cohorts.value = []
  selectedId.value = ''
  nextCursor.value = null
  fetchedCursors.clear()
}

function reportError(cause: unknown): void {
  if (!draft.isCurrent()) return
  if (cause instanceof ElearningApiError && cause.code === 'ROSTER_CHANGED') {
    error.value = 'roster-changed'
    clearSelection()
    return
  }
  error.value = cause instanceof ElearningApiError && [403, 404].includes(cause.status) ? 'forbidden' : 'unavailable'
}

async function loadCohorts(cursor: string | null): Promise<void> {
  if (busy.value || !draft.isCurrent()) return
  if (cursor === null) clearSelection()
  error.value = ''
  busy.value = true
  try {
    const result = await listElearningResultsCohorts(cursor, draft.fetch)
    if (!draft.isCurrent()) return
    if (cursor !== null) fetchedCursors.add(cursor)
    if (result.nextCursor !== null && fetchedCursors.has(result.nextCursor)) {
      nextCursor.value = null
      throw new ElearningApiError('invalid_response', 200)
    }
    if (result.businessTimezone) setBusinessTimezone(result.businessTimezone)
    const existing = new Set(cohorts.value.map(item => item.assignmentId))
    for (const item of result.cohorts) {
      if (existing.has(item.assignmentId)) continue
      existing.add(item.assignmentId)
      cohorts.value.push(item)
    }
    nextCursor.value = result.nextCursor
  } catch (cause) {
    reportError(cause)
  } finally {
    busy.value = false
  }
}

async function submit(): Promise<void> {
  const item = selected.value
  if (busy.value || !item || error.value === 'roster-changed' || !draft.isCurrent()) return
  busy.value = true
  error.value = ''
  try {
    const result = await exportElearningResults(item.assignmentId, item.memberCount, draft.fetch)
    if (!draft.isCurrent()) return
    await router.push({ name: AppRouteNames.MULTITABLE_LEARNING_RESULTS, params: { sheetId: result.sheetId } })
  } catch (cause) {
    reportError(cause)
  } finally {
    busy.value = false
  }
}

watch(draft.stale, clearSelection, { flush: 'sync' })
onMounted(() => void loadCohorts(null))
</script>

<style scoped>
.results-export, .results-export__confirmation, .results-export label {
  display: grid;
  gap: 10px;
}
.results-export {
  margin-block: 16px;
  padding: 16px;
  border: 1px solid var(--ms-border-subtle, #dbe2ea);
  border-radius: 10px;
  background: var(--ms-bg-card, #fff);
}
.results-export h2, .results-export p, .results-export dl {
  margin: 0;
}
.results-export h2 {
  font-size: 1.125rem;
}
.results-export select {
  min-width: 0;
  max-width: 100%;
}
.results-export dl, .results-export__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 20px;
}
.results-export dt {
  font-weight: 600;
}
.results-export dd {
  margin: 4px 0 0;
}
.results-export button {
  justify-self: start;
}
</style>
