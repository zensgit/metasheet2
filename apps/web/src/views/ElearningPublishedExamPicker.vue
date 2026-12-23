<template>
  <fieldset class="exam-picker" :disabled="disabled">
    <legend>{{ isZh ? '已发布考试' : 'Published exams' }}</legend>
    <div class="exam-picker__row">
      <label>
        {{ isZh ? '考试名称' : 'Exam title' }}
        <input type="search" :value="query" maxlength="200" data-testid="elearning-exam-picker-query"
          @input="editQuery" @keydown.enter.prevent="void load(1)">
      </label>
      <button type="button" data-testid="elearning-exam-picker-search" @click="void load(1)">
        {{ isZh ? '搜索考试' : 'Search exams' }}
      </button>
    </div>
    <p v-if="loading || error" role="status">{{ error || (isZh ? '正在查找考试…' : 'Loading exams…') }}</p>
    <template v-if="results">
      <p v-if="!results.items.length" role="status">{{ isZh ? '没有找到已发布考试。' : 'No published exams found.' }}</p>
      <label v-else>
        {{ isZh ? '选择考试' : 'Choose an exam' }}
        <select :value="modelValue" required data-testid="elearning-exam-picker-select" @change="choose">
          <option value="">{{ isZh ? '请选择' : 'Select an exam' }}</option>
          <option v-for="item in results.items" :key="item.examId" :value="item.examId">
            {{ item.title }} · {{ item.questionCount }} {{ isZh ? '题' : 'questions' }} · {{ item.totalScore }} {{ isZh ? '分' : 'points' }}{{ disambiguator(item) }}
          </option>
        </select>
      </label>
      <div v-if="results.total > results.pageSize" class="exam-picker__row">
        <button type="button" :disabled="results.page <= 1" @click="void load(results.page - 1)">
          {{ isZh ? '上一页' : 'Previous page' }}
        </button>
        <span>{{ results.page }} / {{ Math.ceil(results.total / results.pageSize) }}</span>
        <button type="button" :disabled="results.page * results.pageSize >= results.total"
          data-testid="elearning-exam-picker-next" @click="void load(results.page + 1)">
          {{ isZh ? '下一页' : 'Next page' }}
        </button>
      </div>
    </template>
  </fieldset>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { useElearningDraft } from '../composables/useElearningDraft'
import {
  listElearningPublishedExams,
  type ElearningPublishedExam,
  type ElearningPublishedExamPage,
} from '../services/elearning'

const props = defineProps<{ modelValue: string; isZh: boolean; disabled: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
const query = ref('')
const draftSession = useElearningDraft()
const results = ref<ElearningPublishedExamPage | null>(null)
const loading = ref(false)
const error = ref('')
let request = 0

function disambiguator(item: ElearningPublishedExam): string {
  const others = results.value?.items.filter((other) => other.title === item.title && other.examId !== item.examId)
  if (!others?.length) return ''
  let length = 8
  while (length < item.examId.length && others.some((other) => other.examId.startsWith(item.examId.slice(0, length)))) {
    length++
  }
  return ` · #${item.examId.slice(0, length)}`
}

function clearResults(): void {
  request += 1
  results.value = null
  loading.value = false
  error.value = ''
  emit('update:modelValue', '')
}

function editQuery(event: Event): void {
  if (props.disabled || !(event.target instanceof HTMLInputElement)) return
  query.value = event.target.value
  clearResults()
}

async function load(page: number): Promise<void> {
  if (props.disabled || !draftSession.isCurrent()) return
  clearResults()
  const current = request
  loading.value = true
  try {
    const found = await listElearningPublishedExams(query.value.trim(), page, draftSession.fetch)
    if (request === current && draftSession.isCurrent()) results.value = found
  } catch {
    if (request === current && draftSession.isCurrent()) {
      error.value = props.isZh ? '无法加载考试，请重新搜索。' : 'Could not load exams. Search again.'
    }
  } finally {
    if (request === current) loading.value = false
  }
}

function choose(event: Event): void {
  if (props.disabled || !draftSession.isCurrent() || !(event.target instanceof HTMLSelectElement)) return
  const id = event.target.value
  emit('update:modelValue', results.value?.items.some((item) => item.examId === id) ? id : '')
}

onMounted(() => { void load(1) })
onBeforeUnmount(() => { request += 1 })
</script>

<style scoped>
.exam-picker, .exam-picker label { display: grid; gap: 6px; min-width: 0; }
.exam-picker { border: 1px solid #dfe7f4; border-radius: 10px; padding: 12px; gap: 12px; background: #fff; }
.exam-picker__row { display: flex; gap: 8px; align-items: end; flex-wrap: wrap; }
.exam-picker__row label { flex: 1 1 180px; }
.exam-picker input, .exam-picker select, .exam-picker button {
  min-width: 0;
  border-radius: 8px;
  padding: 8px 10px;
  font: inherit;
}
.exam-picker input, .exam-picker select { width: 100%; border: 1px solid #cbd5e1; }
.exam-picker button { border: 0; color: #123154; background: #eef3fb; cursor: pointer; }
.exam-picker button:disabled { opacity: 0.6; cursor: not-allowed; }
</style>
