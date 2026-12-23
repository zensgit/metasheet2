<template>
  <main class="learning-results">
    <ElearningSessionOrgStaleBanner v-if="stale" :is-zh="isZh" @reload="reloadPage" />
    <template v-else>
      <header class="learning-results__header">
        <RouterLink :to="{ name: 'elearning-admin' }">{{ tr('Cloud Classroom', '云课堂管理') }}</RouterLink>
        <h1>{{ tr('Learning results', '学习结果') }}</h1>
        <p v-if="result">
          <strong>{{ result.courseVersionTitle }}</strong>
          · {{ tr('Assigned', '指派时间') }} {{ formatLearningResultsAssignmentTime(result.assignedAt, isZh) }}
          · {{ tr(`${result.total} learners`, `${result.total} 名学员`) }}
        </p>
        <p v-if="result">
          {{ tr(
            'This snapshot shows the last export. For current results, select the same assignment batch in Cloud Classroom and click “Create or refresh analysis table”.',
            '这里显示的是上次导出的快照。要查看最新结果，请在「云课堂管理」中选择同一指派批次，点击「创建或刷新分析表」。',
          ) }}
        </p>
        <p v-if="error" role="alert">{{ error }}</p>
        <p v-if="loading" role="status">{{ tr('Loading learning results…', '正在加载学习结果…') }}</p>
      </header>

      <template v-if="result">
        <div class="learning-results__filters">
          <label>
            {{ tr('Search results', '搜索结果') }}
            <input v-model="search" type="search" />
          </label>
          <label>
            {{ tr('Group by', '分组依据') }}
            <select v-model="groupId" @change="collapsedGroups = []">
              <option value="">{{ tr('No grouping', '不分组') }}</option>
              <option v-for="field in result.fields" :key="field.id" :value="field.id">{{ field.name }}</option>
            </select>
          </label>
        </div>
        <MetaGridTable
          :key="sheetId"
          :rows="rows"
          :visible-fields="result.fields"
          :sort-rules="sort ? [sort] : []"
          :group-field="groupField"
          :collapsed-group-keys="collapsedGroups"
          :search-text="search.trim()"
          :total-rows="rows.length"
          :loading="false"
          :current-page="1"
          :total-pages="1"
          :start-index="0"
          :can-edit="false"
          :can-delete="false"
          :can-create="false"
          :can-comment="false"
          disable-collaboration
          analysis-only
          @toggle-sort="toggleSort"
          @toggle-group="toggleGroup"
        />
      </template>
    </template>
  </main>
</template>

<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import { useElearningSessionOrg } from '../../composables/useElearningSessionOrg'
import { useLocale } from '../../composables/useLocale'
import { ElearningApiError } from '../../services/elearning'
import { getElearningResultsExport, type ElearningResultsExport } from '../../services/elearningResultsExport'
import ElearningSessionOrgStaleBanner from '../../views/ElearningSessionOrgStaleBanner.vue'
import MetaGridTable from '../components/MetaGridTable.vue'
import type { SortRule } from '../composables/useMultitableGrid'
import { setBusinessTimezone } from '../utils/business-timezone'
import { formatFieldDisplay } from '../utils/field-display'
import { formatLearningResultsAssignmentTime } from '../utils/learning-results-time'

const props = defineProps<{ sheetId: string }>()
const { isZh } = useLocale()
const { draft, stale, reloadPage } = useElearningSessionOrg()
const result = shallowRef<ElearningResultsExport | null>(null)
const loading = ref(false)
const failure = ref<'' | 'denied' | 'unavailable'>('')
const search = ref('')
const groupId = ref('')
const collapsedGroups = ref<string[]>([])
const sort = ref<SortRule | null>(null)

function tr(en: string, zh: string): string {
  return isZh.value ? zh : en
}

const error = computed(() => {
  if (failure.value === 'denied') return tr('This learning results table is unavailable to your current session.', '当前会话无法查看此学习结果表。')
  if (failure.value === 'unavailable') return tr('Learning results are temporarily unavailable.', '学习结果暂不可用。')
  return ''
})
const groupField = computed(() => result.value?.fields.find(field => field.id === groupId.value) ?? null)
const collator = computed(() => new Intl.Collator(isZh.value ? 'zh-CN' : 'en', { numeric: true, sensitivity: 'base' }))

const searchableRows = computed(() => {
  const current = result.value
  if (!current) return []
  const zh = isZh.value
  return current.records.map(record => ({
    record,
    fields: current.fields.map(field =>
      formatFieldDisplay({ field, value: record.data[field.id], isZh: zh }).toLocaleLowerCase(),
    ),
  }))
})

const rows = computed(() => {
  const current = result.value
  if (!current) return []
  const query = search.value.trim().toLocaleLowerCase()
  const visible = query
    ? searchableRows.value.filter(row => row.fields.some(value => value.includes(query))).map(row => row.record)
    : current.records
  const rule = sort.value
  const field = rule && current.fields.find(item => item.id === rule.fieldId)
  if (!rule || !field) return visible
  return [...visible].sort((left, right) => {
    const a = left.data[field.id]
    const b = right.data[field.id]
    if (a == null) return b == null ? 0 : 1
    if (b == null) return -1
    const order = field.type === 'number' && typeof a === 'number' && typeof b === 'number'
      ? a - b
      : field.type === 'dateTime' && typeof a === 'string' && typeof b === 'string'
        ? Date.parse(a) - Date.parse(b)
        : collator.value.compare(String(a), String(b))
    return rule.direction === 'asc' ? order : -order
  })
})

function toggleSort(fieldId: string): void {
  const previous = sort.value?.fieldId === fieldId ? sort.value.direction : null
  sort.value = previous === 'desc' ? null : { fieldId, direction: previous === 'asc' ? 'desc' : 'asc' }
}

function toggleGroup(key: string): void {
  const keys = collapsedGroups.value
  collapsedGroups.value = keys.includes(key) ? keys.filter(item => item !== key) : [...keys, key]
}

function clearResults(): void {
  result.value = null
  loading.value = false
  failure.value = ''
  search.value = ''
  groupId.value = ''
  collapsedGroups.value = []
  sort.value = null
}

watch(stale, clearResults, { flush: 'sync' })
watch(() => props.sheetId, async (sheetId, _previous, onCleanup) => {
  clearResults()
  if (!sheetId || !draft.isCurrent()) return
  let current = true
  onCleanup(() => { current = false })
  const isCurrent = () => current && sheetId === props.sheetId && draft.isCurrent()
  loading.value = true
  try {
    const data = await getElearningResultsExport(sheetId, draft.fetch)
    if (!isCurrent()) return
    if (data.businessTimezone) setBusinessTimezone(data.businessTimezone)
    result.value = data
  } catch (cause) {
    if (isCurrent()) {
      failure.value = cause instanceof ElearningApiError && [403, 404].includes(cause.status) ? 'denied' : 'unavailable'
    }
  } finally {
    if (isCurrent()) loading.value = false
  }
}, { immediate: true })
</script>

<style scoped>
.learning-results {
  display: grid;
  gap: 16px;
  margin: 0 auto;
  padding: 24px;
  min-width: 0;
  max-width: 1800px;
}
.learning-results__header, .learning-results__filters label {
  display: grid;
  gap: 8px;
}
.learning-results__header h1, .learning-results__header p {
  margin: 0;
}
.learning-results__header a {
  width: fit-content;
}
.learning-results__filters {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 20px;
}
.learning-results :deep(.meta-grid__table-wrap) {
  max-height: 65vh;
  max-height: 65dvh;
}
</style>
